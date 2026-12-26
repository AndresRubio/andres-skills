"""Rules that read comments, in any language source_text knows the comment syntax of."""
import re

from source_text import comment_words

from . import Hit, Rule

I = re.IGNORECASE
ELLIPSIS = "(?:[.]{3}|" + chr(0x2026) + ")"
STAND_IN = r"(?:existing|rest|remaining|unchanged|previous|original|other|same|omitted|snip\w*|more)"
# What a placeholder says it left out. A comment about data ("existing keys are left
# unchanged") names none of these.
CODE_NOUN = (r"(?:code|implementation|logic|methods?|functions?|imports?|class(?:es)?|components?|"
             r"handlers?|routes?|tests?|file|module|fields?|cases?)")
LEFT_OUT = (r"(?:(?:remains?|stays?|is|are) (?:unchanged|the same|as (?:is|before))"
            r"|(?:goes |go )?here|unchanged|omitted|as before)")
END = r"\s*(?:" + ELLIPSIS + r"|[.])?$"

# G1. A comment standing where code should be. Every shape takes the whole comment, or opens
# it with an ellipsis and a space, so a sentence that happens to say "the rest of the file"
# is left alone, and so is a spread such as `...rest` in a doc comment.
PLACEHOLDER = re.compile(
    # an ellipsis alone, "... existing code ...", "... rest of the file", "... (omitted)"
    r"^" + ELLIPSIS + r"(?:$|.*" + ELLIPSIS + r"$|\s+(?:keep |leave )?\(?" + STAND_IN + r"\b)"
    # "rest of the code", "the rest of the function stays the same", "existing imports here"
    r"|^(?:the )?(?:rest of (?:the |your |this )?|(?:existing|previous|original|remaining|other) )"
    + CODE_NOUN + r"(?: [\w ]{0,20}?\b" + LEFT_OUT + r"|\s*" + ELLIPSIS + r")?" + END +
    r"|^(?:keep|leave) the rest (?:unchanged|as is|the same)" + END +
    r"|\b(?:implementation|code|logic) (?:goes|would go|will go) here\b"
    r"|\b(?:your|add|insert|put) (?:your |the )?(?:code|implementation|logic) here\b"
    r"|^(?:[\w.]+\s+){0,3}(?:omitted|truncated|snipped|elided) for brevity\W*$", I)

# G2. Words meant for the person in the chat.
CHAT = re.compile(
    r"\bhere(?:'s| is) the (?:updated|fixed|corrected|new|complete|full|modified|revised) "
    r"(?:code|version|function|implementation|file|method|class|component|script|snippet|solution)\b"
    # A bare "I fixed" has to open the comment: in "(I fixed, OLD-77)" the I is a column name.
    r"|(?:\bI(?:'ve| have)|^I) (?:added|updated|changed|fixed|removed|modified|implemented|refactored)\b"
    r"|\bas you (?:requested|asked)\b|\bas requested\W*$"
    r"|\b(?:as )?per your (?:request|feedback|instructions?)\b"
    r"|\byou(?:'re| are) (?:absolutely )?right\b|\bas an AI\b|\bhope this helps\b"
    r"|\blet me know if\b", I)

# G3. A check switched off with no reason given. The directive has to open the comment, so a
# sentence that names one is left alone, and a second comment after it counts as the reason.
SUPPRESSION = re.compile(
    r"^#\s*noqa\b(?!\s*:\s*[A-Z])(?!\s*#\s*\w)"
    r"|^#\s*type:\s*ignore\b(?!\[)(?!\s*#\s*\w)"
    r"|^#\s*pragma:\s*no cover\b(?!\s*[-:(,#]\s*\w)"
    r"|^(?://|/\*+)\s*@ts-(?:ignore|nocheck)\b"
    r"|^(?://|/\*+)\s*@ts-expect-error\b(?![ \t:-]*\w)"
    # no rule named, or a rule with no `-- reason` after it
    r"|^(?://|/\*+)\s*(?:eslint-disable|oxlint-disable)(?:-next-line|-line)?(?![\w-])"
    r"(?!\s+[@\w/,\s-]+?\s--\s+\S)")

# G4. A comment about the edit that was made, which belongs in the commit message.
EDIT_NOTE = re.compile(
    r"^(?:added|changed|updated|removed|fixed|modified|refactored|replaced)"
    r"(?::| (?:to|the|a|an|this|from|for|unused|new|error|support|missing|check|validation|handling)\b)"
    r"|^new:|\((?:new|updated|added|changed|fixed|modified)\)$", I)

# G5. A comment that walks the reader through the code step by step.
NARRATION = re.compile(
    r"^(?:step \d+\s*[:.-]|(?:first|now|next|then|finally),? (?:we|let's|let us)\b|let's\b)", I)

# G6. A line of five or more of the same mark, with or without a title.
BANNER = re.compile(r"([=\-#*~_])\1{4,}")
# The markers a comment starts and ends with are no banner: a row of stars opens a block.
BANNER_EDGE = re.compile(r"^/?\*+/?$|^#+$|^-+$")

# G7. Pictographs, and the few older marks that chat output is fond of: the green check,
# the red cross, sparkles, the warning sign, the bolt, the star, the red question and
# exclamation marks. Arrows, box drawing and plain check marks and crosses are left
# alone, since a comment may name a button.
OLDER_MARKS = "".join(map(chr, (0x2705, 0x274C, 0x274E, 0x2728, 0x26A0, 0x26A1, 0x2B50, 0x2757, 0x2753)))
EMOJI = re.compile("[" + chr(0x1F300) + "-" + chr(0x1FAFF) + OLDER_MARKS + "]")
LOG_CALL = re.compile(
    r"\b(?:print|printf|println!?|echo|console\.\w+|log(?:ger|ging)?\.\w+|fmt\.Print\w*)\b")


CURLY_QUOTE = chr(0x2019)


def _said(comment):
    """A comment's words as the patterns read them: markers and any brackets around the
    whole of it taken off, and a curly apostrophe made straight."""
    words = comment_words(comment).replace(CURLY_QUOTE, "'")
    if words[:1] in tuple("([{<") and words[-1:] in tuple(")]}>"):
        words = words[1:-1].strip()
    return words


def _by_comment(pattern, raw=False):
    """A check that flags each line whose comment matches. With `raw` the pattern reads the
    comment with its markers on, which the suppression patterns need."""
    def check(source):
        for number, comment in enumerate(source.comments, 1):
            if comment and pattern.search(comment if raw else _said(comment)):
                yield Hit(number)
    return check


def _banners(source):
    found = [number for number, comment in enumerate(source.comments, 1)
             if comment and BANNER.search(comment) and not BANNER_EDGE.match(comment)]
    # A file that already had banners keeps its own convention.
    if source.added is not None and any(number not in source.added for number in found):
        return
    for number in found:
        yield Hit(number)


def _emoji(source):
    for number, (comment, raw, code) in enumerate(zip(source.comments, source.lines, source.code_lines), 1):
        if EMOJI.search(comment) or (EMOJI.search(raw) and LOG_CALL.search(code)):
            yield Hit(number)


RULES = [
    Rule("G1", True, None,
         "a placeholder comment stands where code should be. Write the code, or leave the lines "
         "that were there.", _by_comment(PLACEHOLDER)),
    Rule("G2", True, None,
         "this comment talks to the person in the chat. Say what the code does, or delete it.",
         _by_comment(CHAT)),
    Rule("G3", True, None,
         "a check is switched off with no reason. Fix what it reports, or name the rule and say "
         "why it is wrong here.", _by_comment(SUPPRESSION, raw=True)),
    Rule("G4", False, None,
         "this comment describes the edit, which is the commit message's job. Say what the code "
         "does or delete it.", _by_comment(EDIT_NOTE)),
    Rule("G5", False, None,
         "a step-by-step narration comment. Keep a comment only where the code can't say why.",
         _by_comment(NARRATION)),
    Rule("G6", False, None,
         "a decorative banner comment. Delete it, or split the file if it needs sections.",
         _banners),
    Rule("G7", False, None,
         "an emoji in a comment or a log line. Use words.", _emoji),
]
