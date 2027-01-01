import { readFileSync } from 'node:fs';
import path from 'node:path';

// The run guard's logic. hooks/guard.mjs is the thin I/O wrapper around it.
//
// A seatbelt, not a security boundary: it reads a Bash command as text and refuses the
// shapes that push somewhere other than the run's pipeline/* branch, or that merge. A command
// that pushes may contain nothing but the vars.sh source, cd, git add, git commit, git status
// and a tail/head of the push's output, so nothing in it can change what is pushed. A script
// written to a file and then run gets past it, and so does a .git/config or hook edited by a
// file write in an earlier call. The boundaries are a token scoped to the repo and branch
// protection.

// A denial is one of two kinds. 'reshape': the push is fine and only what surrounds it is wrong,
// so the agent can split the command and carry on. 'forbidden': anything else (a bad push, a
// merge, a remote or config change, a command it can't read, anything that could change what
// is pushed), so the agent should stop.
const ALLOW = { allow: true };
const deny = (reason, kind = 'forbidden') => ({ allow: false, reason, kind });

// --- activation ---

// A run switches the guard on for its session at Setup: the command that creates the run
// folder names Setup's mktemp template, and every later pipeline command sources that
// folder's vars.sh. Merely mentioning the pipeline home (ls, grep) doesn't count.
export function isActivating(command) {
  return command.includes('/runs/run-XXXXXX') || /\/runs\/run-[A-Za-z0-9]+\/vars\.sh/.test(command);
}

// --- merges and ref writes (raw text, including text inside quotes, and dequoted words) ---

// The API rules match endpoint paths (repos/<owner>/<repo>/…) and the GraphQL rule matches only
// a command that mentions graphql, so file names like docs/git/refs.md don't trip them. They run
// twice: over the raw text, and over the dequoted words once the command is tokenized, so
// `pulls/1/mer"ge"` reassembles and is caught. GitHub's API paths are case-insensitive, so the
// path rules are too.
const MERGE_RULES = [
  [/\bpr\s+merge\b/, 'merging a pull request'],
  [/\bgh\s+alias\b/, 'gh aliases'],
  // Nothing in the pipeline approves or requests changes (an App approval may count toward required reviews).
  [/\bpr\s+review\b/, 'reviewing (approving or requesting changes on) a pull request'],
  [/\/pulls\/[^/\s'"]+\/reviews\b/i, 'the pull request reviews API'],
];
// These two and the contents rule read what follows the first repos/ of each word (repoPaths).
const REPO_PATH_RULES = [
  [/.\/(?:pulls\/[^/]+\/merge|merges)\b/i, 'the merge API'],
  [/.\/git\/(?:refs|commits|trees|tags)\b/i, 'git objects or refs through the API'],
];
const CONTENTS_PATH = /.\/contents\//i;
const GRAPHQL_MERGE = /\b(mergePullRequest|enablePullRequestAutoMerge|mergeBranch|createCommitOnBranch|updateRefs?)\b/;
const GRAPHQL_REVIEW = /\b(addPullRequestReview|submitPullRequestReview|approvePullRequest)\b/;

const WRITE_FLAGS = [
  /(?:^|[\s'"])(?:-X|--method)[\s=]*['"]?(?:PUT|POST|PATCH|DELETE)\b/i,
  /(?:^|[\s'"])-[fF]/,
  /(?:^|[\s'"])--(?:field|raw-field|input)\b/,
];

// What follows the first repos/ in each word of the text; quotes end a word too. Whatever a later
// repos/ in the same word would match, the first one matches, so reading from there alone finds
// the same paths, and a word that repeats repos/ is not scanned once per repeat.
function repoPaths(text) {
  return text.split(/[\s'"]+/).flatMap((word) => {
    const at = word.search(/repos\//i);
    return at < 0 ? [] : [word.slice(at + 'repos/'.length)];
  });
}

function mergeProblem(command) {
  for (const [pattern, reason] of MERGE_RULES) {
    if (pattern.test(command)) return reason;
  }
  const paths = repoPaths(command);
  for (const [pattern, reason] of REPO_PATH_RULES) {
    if (paths.some((p) => pattern.test(p))) return reason;
  }
  if (/graphql/i.test(command) && GRAPHQL_MERGE.test(command)) {
    return 'a GraphQL mutation that merges or moves a branch';
  }
  if (/graphql/i.test(command) && GRAPHQL_REVIEW.test(command)) {
    return 'a GraphQL mutation that reviews (approves or requests changes on) a pull request';
  }
  if (paths.some((p) => CONTENTS_PATH.test(p)) && WRITE_FLAGS.some((flag) => flag.test(command))) {
    return 'writing files through the contents API';
  }
  return null;
}

// --- tokenizer ---

// A text that never closes a quote or a parenthesis, or breaks off some other way. Either the shell
// whose reading this is can't read it to the end, or the tokenizer lost its place.
class Unparseable extends Error {}
// A text that a shell can read and the tokenizer can't.
class Unsupported extends Unparseable {}
// A text the guard gives up on: the command is refused, whatever the rest of it says.
class TooComplex extends Error {}

// Words that stand in front of a command without being it: the shell's compound-command words, and
// the builtins that run the command after them.
const COMMAND_PREFIXES = new Set(['{', '!', 'if', 'then', 'elif', 'else', 'while', 'until', 'do', 'time', 'coproc', 'command', 'builtin', 'exec']);
// Words that end a compound command. Another of the shell's words can follow one directly (`fi esac`).
const COMPOUND_ENDS = new Set(['}', 'fi', 'done', 'esac']);
const PLAIN_WORD = /[^\s;&|()<>'"`$\\]+(?=[\s;&|()<>]|$)/y;

// A heredoc's operator and the word that ends it. `<<<` is none, and nor is the shift in $((1<<n)).
const HEREDOC = /(?<!<)<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z_][\w.-]*))(?![\w.)-])/y;

// Whether s[i] starts a $$, the shell's own number, so the second $ starts nothing. In front of a '
// zsh takes the two apart and reads a $'...'.
const isPid = (s, i, shell) => s[i] === '$' && s[i + 1] === '$' && (shell === 'bash' || s[i + 2] !== "'");

// What ends each thing that is not a command.
const CLOSERS = { '"': '"', '${': '}', '"${': '}' };

// s[from] starts a `(`, a `$(` or a `${`: returns the index after what closes it. A ) closes nothing
// when it is quoted, in a comment, or after a pattern of a `case`, and `case` and `esac` are the
// shell's words only where a command can start, so `echo case` opens nothing. What is still open is
// kept in a list and not in nested calls, so no depth can overflow the stack. `quoted` says that
// `from` is inside double quotes. `reading` is { shell, budget }: whose reading this is, and how much
// may be read twice (see spend). The shells differ on a ' inside "${...}": to find the }, bash pairs
// them as it does outside double quotes, and zsh takes each for an ordinary character.
function skipNested(s, from, reading, quoted = false) {
  const { shell } = reading;
  const opened = []; // '(', '$(', '"', '${', '"${' (one where a ' is an ordinary character) and 'case'
  let commandStart = false; // whether a command can start at i
  let wordStart = false; // whether a word, so also a comment, can
  let heredocs = []; // the ones whose text starts on the next line; null once one never ends
  let heredoc;
  let i = from;
  const step = (length, starts) => {
    i += length;
    commandStart = wordStart = starts;
  };
  do {
    const c = s[i];
    const top = opened.at(-1);
    if (isPid(s, i, shell)) {
      step(2, false);
    } else if (c === '$' && s[i + 1] === '(') {
      opened.push('$(');
      step(2, true);
    } else if (c === '$' && s[i + 1] === '{') {
      const inDouble = top ? top === '"' || top === '"${' : quoted;
      opened.push(inDouble && shell === 'zsh' ? '"${' : '${');
      step(2, false);
    } else if (CLOSERS[top] === c) {
      opened.pop();
      i += 1;
    } else if (c === '"') {
      opened.push('"');
      step(1, false);
    } else if (CLOSERS[top]) {
      i = skipCharacter(s, i, top !== '${');
    } else if (c === ' ' || c === '\t' || c === '\r') {
      wordStart = true;
      i += 1;
    } else if (c === '#' && wordStart) {
      const newline = s.indexOf('\n', i);
      i = newline < 0 ? s.length : newline;
    } else if (c === '(') {
      opened.push('(');
      step(1, true);
      wordStart = false; // `(#12)` is text far more often than a comment
    } else if (c === ')') {
      if (top !== 'case') opened.pop();
      step(1, top !== '$(' && opened.at(-1) === 'case'); // after a pattern, `a)` or `(a)`, comes a command
    } else if (c === ';' || c === '&' || c === '|') {
      step(1, true);
    } else if (c === '\n') {
      const after = heredocs && skipHeredocs(s, i + 1, heredocs, reading);
      heredocs = after && [];
      step((after ?? i + 1) - i, true);
    } else if (c === '<' && (HEREDOC.lastIndex = i, heredoc = HEREDOC.exec(s))) {
      heredocs?.push(heredoc);
      step(heredoc[0].length, false);
    } else {
      PLAIN_WORD.lastIndex = i;
      const word = commandStart ? PLAIN_WORD.exec(s)?.[0] : undefined;
      if (word === 'case') opened.push('case');
      else if (word === 'esac' && top === 'case') opened.pop();
      i = word ? i + word.length : skipCharacter(s, i, false);
      commandStart = COMMAND_PREFIXES.has(word) || COMPOUND_ENDS.has(word);
      wordStart = false;
    }
  } while (opened.length > 0 && i < s.length);
  if (opened.length > 0) throw new Unparseable('unbalanced parenthesis, brace or double quote');
  return i;
}

// The index after the texts of `heredocs`, the first of which starts at i, or null when one never ends.
function skipHeredocs(s, from, heredocs, { budget }) {
  let i = from;
  for (const [, tabs, ...words] of heredocs) {
    const end = words.find(Boolean);
    let line;
    do {
      if (i >= s.length) {
        spend(budget, i - from);
        return null;
      }
      const newline = s.indexOf('\n', i);
      const next = newline < 0 ? s.length : newline + 1;
      line = s.slice(i, newline < 0 ? next : newline);
      i = next;
    } while ((tabs ? line.replace(/^\t+/, '') : line) !== end);
  }
  return i;
}

// The index after the character at i, or after what it opens: an escape, a '...', a $'...' or
// backticks. `quoted` says that a ' is an ordinary character here.
function skipCharacter(s, i, quoted) {
  const c = s[i];
  if (c === '\\') return i + 2;
  if (c === "'" && !quoted) return skipTo("'", s, i);
  if (c === '$' && s[i + 1] === "'" && !quoted) return skipEscaped("'", s, i + 1);
  if (c === '`') return skipEscaped('`', s, i);
  return i + 1;
}

// The index after the next `close`.
function skipTo(close, s, open) {
  const end = s.indexOf(close, open + 1);
  if (end < 0) throw new Unparseable(`no ${close} to close it`);
  return end + 1;
}

// The same where a backslash takes the character after it along, so $'\'' ends at the third quote.
function skipEscaped(close, s, open) {
  for (let i = open + 1; i < s.length; i += s[i] === '\\' ? 2 : 1) {
    if (s[i] === close) return i + 1;
  }
  throw new Unparseable(`no ${close} to close it`);
}

// Whether a shell can take the text between `$((` and `))` for arithmetic. Shells differ in how they
// count a ) in quotes, in a comment or in a `case`, and one that counts differently runs the text as
// a command. So it counts as arithmetic only with no comment, no `case`, and every ( and ) paired.
const CASE_OR_COMMENT = /(?:^|[\s;&|(])(?:case\s|#)/;

function canBeArithmetic(text) {
  let depth = 0;
  for (const c of text) {
    if (c === '(') depth += 1;
    else if (c === ')' && (depth -= 1) < 0) return false;
  }
  return depth === 0 && !CASE_OR_COMMENT.test(text);
}

// Some text is read more than once: a substitution inside another one in an expansion, and what follows
// a heredoc that never ends. Without a limit on that, a long command could take the hook past its
// timeout, which counts as allow.
function spend(budget, characters) {
  budget.left -= characters;
  if (budget.left < 0) throw new TooComplex();
}

// s[i] starts a `$(`: returns the index after it, and whether it is arithmetic. `$((` is when its
// parentheses close together, else it is a subshell in a substitution.
function readParens(s, i, reading) {
  const end = skipNested(s, i, reading);
  const arithmetic = s[i + 2] === '(' && skipNested(s, i + 2, reading) === end - 1
    && canBeArithmetic(s.slice(i + 3, end - 2));
  return { end, arithmetic };
}

// The command between two backticks: the shell takes one level of backslashes off before it runs it.
const inBackticks = (text, quoted) => text.replace(quoted ? /\\([$`"\\])/g : /\\([$`\\])/g, '$1');

// The commands that can run inside a ${...} or a $((...)). Whether a quote in there quotes or is text
// depends on the shell, on its version and on what is around the expansion. So each $( counts, and so
// does what is between one backtick and the next, in quotes or not.
function commandsIn(text, reading) {
  const commands = [];
  let quoteEnd = -1; // where the last ' so far ends, if it quotes
  let backtick = -1; // the last one so far
  for (let i = 0; i < text.length; i += text[i] === '\\' ? 2 : 1) {
    if (text[i] === "'" && i > quoteEnd) {
      quoteEnd = text.indexOf("'", i + 1);
    } else if (text[i] === '`') {
      const inside = backtick < 0 ? '' : text.slice(backtick + 1, i);
      commands.push(...new Set([inBackticks(inside, false), inBackticks(inside, true)]));
      backtick = i;
    } else if (text[i] === '$' && text[i + 1] === '(') {
      let end = text.length;
      try {
        const parens = readParens(text, i, reading);
        end = parens.end;
        if (!parens.arithmetic) commands.push(text.slice(i + 2, end - 1));
      } catch (err) {
        if (!(err instanceof Unparseable)) throw err;
        if (i > quoteEnd) throw new TooComplex(); // in quotes it is text, as in ${A//'$('/}
      }
      spend(reading.budget, end - i); // an opener inside this one is read again
    }
  }
  return commands;
}

const REDIRECT_OP = /^(?:&>>|&>|<<<|<<-|<<|>>|>&|>\||<>|<&|>|<)/;

// Splits a command the way a POSIX shell would: into segments (separated by && || ; | & newline
// ( and )), each with its words and redirections. A word is { text, raw, expands, subst,
// start, end }: `text` has the quotes removed and any expansion left as written, `raw` is the
// source slice, `expands` is true when the word contains a $ expansion or a backtick, and
// `subst` when it contains a command substitution (also inside ${...}). `seps` lists every
// separator in order, empty segments included, so a whitelist can see exactly what joined the
// segments. `nested` lists the commands inside the expansions. `reading` is as in skipNested.
// `failed` says that the text can't be tokenized to its end (a quote that never closes, and so on),
// and then the lists hold what came before: bash runs a command line by line, so it has already run
// the lines before the one it can't read. For a heredoc, a <<< or a <( they are empty.
function tokenize(text, reading) {
  const tokenizer = new Tokenizer(text, reading);
  try {
    return tokenizer.run();
  } catch (err) {
    if (!(err instanceof Unparseable)) throw err;
    if (err instanceof Unsupported) return { segments: [], seps: [], nested: [], failed: true };
    return { segments: tokenizer.segments, seps: tokenizer.seps, nested: tokenizer.nested, failed: true };
  }
}

const emptySegment = () => ({ words: [], redirs: [], subst: false, start: -1, end: -1 });

// One pass over one command. Each take* and read* method starts at this.i and leaves it after
// what it consumed.
class Tokenizer {
  constructor(cmd, reading) {
    this.cmd = cmd;
    this.reading = reading;
    this.i = 0;
    this.segments = [];
    this.seps = [];
    this.nested = [];
    this.seg = emptySegment();
    this.word = null;
    this.pending = null; // a redirection operator still waiting for its target word
  }

  run() {
    while (this.i < this.cmd.length) this.readNext();
    this.endSegment();
    return { segments: this.segments, seps: this.seps, nested: this.nested };
  }

  readNext() {
    const { cmd, i } = this;
    const c = cmd[i];
    if (c === ' ' || c === '\t' || c === '\r') {
      this.endWord();
      this.i += 1;
    } else if (c === '\\') this.takeEscaped();
    else if (c === "'") {
      const end = skipTo("'", cmd, i);
      this.take(cmd.slice(i + 1, end - 1), end);
    } else if (c === '"') this.takeDouble();
    else if (c === '`') this.takeBackticks();
    else if (c === '$') this.takeDollar();
    else if (c === '#' && !this.word) this.skipComment();
    else if (c === '<' || c === '>' || (c === '&' && cmd[i + 1] === '>')) this.readRedirect();
    else if ('\n;&|()'.includes(c)) this.readSeparator();
    else this.take(c, i + 1);
  }

  touch(from, to) {
    if (this.seg.start < 0) this.seg.start = from;
    this.seg.end = to;
  }

  ensureWord() {
    this.word ??= { text: '', raw: '', expands: false, subst: false, start: this.i, end: this.i };
    return this.word;
  }

  // Adds `text` to the current word and moves on to `to`.
  take(text, to, flags = {}) {
    const w = this.ensureWord();
    w.text += text;
    w.end = to;
    if (flags.expands) w.expands = true;
    if (flags.subst) w.subst = w.expands = true;
    this.i = to;
  }

  endWord() {
    const { word, pending, seg } = this;
    if (!word) return;
    word.raw = this.cmd.slice(word.start, word.end);
    if (pending) {
      seg.redirs.push({ op: pending.op, target: word });
      this.touch(pending.start, word.end);
      this.pending = null;
    } else {
      seg.words.push(word);
      this.touch(word.start, word.end);
    }
    if (word.subst) seg.subst = true;
    this.word = null;
  }

  endSegment() {
    this.endWord();
    if (this.pending) throw new Unparseable('redirection without a target');
    if (this.seg.words.length || this.seg.redirs.length) this.segments.push(this.seg);
    this.seg = emptySegment();
  }

  takeEscaped() {
    const next = this.cmd[this.i + 1];
    if (next === undefined) throw new Unparseable('trailing backslash');
    if (next === '\n') this.i += 2; // a continued line
    else this.take(next, this.i + 2);
  }

  // A $(...) or ${...} is taken whole, and the commands inside it go to `nested`. So is a $'...', whose
  // escapes stay as they are, so it counts as an expansion. A plain $NAME is taken one character at a
  // time (the name's characters come through as literals).
  takeDollar(quoted = false) {
    const { cmd, i, reading } = this;
    const next = cmd[i + 1];
    if (next === '(') {
      const { end, arithmetic } = readParens(cmd, i, reading);
      if (arithmetic) this.nestCommandsIn(cmd.slice(i + 3, end - 2));
      else this.nested.push(cmd.slice(i + 2, end - 1));
      this.take(cmd.slice(i, end), end, { subst: true });
    } else if (next === '{') {
      const end = skipNested(cmd, i, reading, quoted);
      const inside = cmd.slice(i + 2, end - 1);
      this.nestCommandsIn(inside);
      this.take(cmd.slice(i, end), end, { expands: true, subst: /\$\(|`/.test(inside) });
    } else if (next === "'" && !quoted) {
      const end = skipEscaped("'", cmd, i + 1);
      this.take(cmd.slice(i + 2, end - 1), end, { expands: true });
    } else {
      const end = i + (isPid(cmd, i, reading.shell) ? 2 : 1);
      this.take(cmd.slice(i, end), end, { expands: true });
    }
  }

  // One at a time: there can be more of them than a call takes arguments.
  nestCommandsIn(text) {
    for (const command of commandsIn(text, this.reading)) this.nested.push(command);
  }

  takeBackticks(quoted = false) {
    const { cmd, i } = this;
    const end = skipEscaped('`', cmd, i);
    this.nested.push(inBackticks(cmd.slice(i + 1, end - 1), quoted));
    this.take(cmd.slice(i, end), end, { subst: true });
  }

  takeDouble() {
    const { cmd } = this;
    const w = this.ensureWord();
    this.i += 1;
    while (cmd[this.i] !== '"') {
      const c = cmd[this.i];
      if (c === undefined) throw new Unparseable('unbalanced double quote');
      if (c === '\\') this.takeEscapedInDouble();
      else if (c === '$') this.takeDollar(true);
      else if (c === '`') this.takeBackticks(true);
      else this.take(c, this.i + 1);
    }
    this.i += 1;
    w.end = this.i; // an empty "" adds no text, but still ends the word here
  }

  takeEscapedInDouble() {
    const next = this.cmd[this.i + 1];
    if (next === undefined) throw new Unparseable('trailing backslash');
    if (next === '\n') this.i += 2;
    else this.take('$`"\\'.includes(next) ? next : `\\${next}`, this.i + 2);
  }

  skipComment() {
    const newline = this.cmd.indexOf('\n', this.i);
    this.i = newline < 0 ? this.cmd.length : newline;
  }

  readRedirect() {
    const { cmd, i, word } = this;
    const op = REDIRECT_OP.exec(cmd.slice(i, i + 3))[0];
    if (op.startsWith('<<')) throw new Unsupported('heredoc');
    if (cmd[i + op.length] === '(') throw new Unsupported('process substitution');
    let start = i;
    if (word && !word.expands && /^\d+$/.test(word.text) && cmd.slice(word.start, word.end) === word.text) {
      start = word.start; // `2>&1`: the digits are the file descriptor, not an argument
      this.word = null;
    } else {
      this.endWord();
    }
    if (this.pending) throw new Unparseable('redirection without a target');
    this.pending = { op, start };
    this.i += op.length;
  }

  readSeparator() {
    const { cmd, i } = this;
    this.endSegment();
    const width = (cmd[i] === '&' || cmd[i] === '|') && cmd[i + 1] === cmd[i] ? 2 : 1;
    this.seps.push(cmd.slice(i, i + width));
    this.i += width;
  }
}

// --- reading the segments ---

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;

// What a segment runs: `words` is the command and its arguments, and `assigns` and `prefixes`
// count the VAR=value words and the command prefixes in front of it. Every rule below reads the
// command from here, so none of them can miss a git that comes after a `then` or a `{`.
function split(seg) {
  let assigns = 0;
  let prefixes = 0;
  for (const { raw, text } of seg.words) {
    if (ASSIGNMENT.test(raw)) assigns += 1;
    else if (COMMAND_PREFIXES.has(text) || (prefixes > 0 && text === '-p')) prefixes += 1; // `time -p`, `command -p`
    else break;
  }
  return { assigns, prefixes, words: seg.words.slice(assigns + prefixes) };
}

// A literal path ending in git or gh. Case-insensitive, because a case-insensitive file system
// runs `GIT` and `/usr/bin/Git` as git.
const isGit = (w) => !w.expands && /^(?:[^*?[]*\/)?git$/i.test(w.text);
const isGh = (w) => !w.expands && /^(?:[^*?[]*\/)?gh$/i.test(w.text);
// A word the guard can't read (an expansion or a glob). As a first word followed by a push word
// it is treated as a push it can't vouch for; as the subcommand of git or gh it is denied.
// `[` and `[[` on their own are the shell's test commands: a bracket glob needs its closing bracket.
const SHELL_TESTS = new Set(['[', '[[']);
const isDynamic = (w) => w.expands || (/[*?[]/.test(w.text) && !SHELL_TESTS.has(w.text));

function isPushSegment({ words }) {
  return words.length >= 2 && (isGit(words[0]) || isDynamic(words[0])) && words.slice(1).some((w) => w.text === 'push');
}

const isPipelineBranchName = (text) => (
  /^pipeline\/[A-Za-z0-9._/-]+$/.test(text) && !text.includes('..') && !text.endsWith('/') && !text.endsWith('.lock')
);
const BRANCH_FORMS = new Set(['$BRANCH', '"$BRANCH"', '${BRANCH}', '"${BRANCH}"']);

// 'literal' for a pipeline/ branch written out, 'var' for exactly $BRANCH, else null.
function refForm(word) {
  if (BRANCH_FORMS.has(word.raw)) return 'var';
  return !word.expands && isPipelineBranchName(word.text) ? 'literal' : null;
}

function flagProblem(flag) {
  if (flag === '--force-if-includes' || flag.startsWith('--force') || /^-[A-Za-z]*f[A-Za-z]*$/.test(flag)) return 'force-push';
  if (flag === '-d' || flag === '--delete') return 'deleting a remote branch';
  if (['--mirror', '--all', '--tags', '--prune', '--follow-tags'].includes(flag)) return 'pushing more than the run branch';
  return 'a push flag other than -u or --set-upstream';
}

function refProblem(word) {
  if (word.text.startsWith('+')) return 'force-push (a leading + on the refspec)';
  return "a refspec that isn't a pipeline/ branch";
}

// Redirections are allowed only to /dev/null or as a file-descriptor duplication (2>&1, >&2).
function redirectProblem(seg) {
  for (const { op, target } of seg.redirs) {
    const dup = (op === '>&' || op === '<&') && /^(\d+|-)$/.test(target.text);
    if (target.expands || !(dup || target.text === '/dev/null')) {
      return 'a redirection on a push to anywhere but /dev/null';
    }
  }
  return null;
}

// Checks one push segment against the one allowed shape:
//   git push [-u|--set-upstream] origin <pipeline/... | $BRANCH>
// Returns { reason } when it's denied, or { usesBranchVar } when it's allowed. A redirection on
// the push itself is the one problem that is only about shape: it returns { reason, reshape,
// usesBranchVar } so the caller can still look at the rest of the command.
function inspectPush(seg, parts) {
  if (parts.assigns > 0) return { reason: 'environment assignments before git' };
  if (parts.prefixes > 0) return { reason: 'a push behind a shell keyword or a command prefix' };
  if (!isGit(parts.words[0])) return { reason: "a command the guard can't identify as git, followed by push" };
  const [, sub, ...args] = parts.words;
  if (sub.text.startsWith('-')) return { reason: 'git options before push' };
  if (sub.text !== 'push') return { reason: 'a push through another git subcommand' };

  let rest = args;
  if (rest[0] && !rest[0].expands && (rest[0].text === '-u' || rest[0].text === '--set-upstream')) rest = rest.slice(1);
  const flag = rest.find((w) => w.text.startsWith('-'));
  if (flag) return { reason: flagProblem(flag.text) };
  if (rest.length === 0) return { reason: 'a push with no remote or branch named' };
  if (rest[0].expands || rest[0].text !== 'origin') return { reason: 'a remote other than origin' };
  if (rest.length === 1) return { reason: 'a push with no branch named' };
  if (rest.length > 2) return { reason: 'more than one refspec' };

  const form = refForm(rest[1]);
  if (!form) return { reason: refProblem(rest[1]) };
  const redirect = redirectProblem(seg);
  if (redirect) return { reason: redirect, reshape: true, usesBranchVar: form === 'var' };
  return { usesBranchVar: form === 'var' };
}

// --- merges by another spelling, remotes and push-related config ---

// `gh pr merge` or `gh pr review` with the words split up or quoted: gh, then pr, then merge or review.
function ghMergeProblem(segments) {
  for (const seg of segments) {
    const { words } = split(seg);
    if (words.length < 3 || !isGh(words[0])) continue;
    const texts = words.slice(1).map((w) => w.text.toLowerCase());
    const pr = texts.indexOf('pr');
    if (pr >= 0 && texts.indexOf('merge', pr + 1) > pr) return 'merging a pull request';
    if (pr >= 0 && texts.indexOf('review', pr + 1) > pr) return 'reviewing (approving or requesting changes on) a pull request';
  }
  return null;
}

// A git or gh subcommand the guard can't read (`g=push; git $g origin main`) is forbidden: the
// guard can't tell what it runs. git's subcommand is the first word that isn't an option or an
// option's value; gh's is words[1], and for `gh pr` the first word after its flags (skipping
// -R/--repo and their values). A dynamic first word followed by a dynamic second word is the
// same thing (`$g $p origin main`).
const HIDDEN_SUBCOMMAND = 'a git or gh subcommand hidden in a variable or glob';
const GIT_OPTIONS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);

function skipFlags(words, from, withValue) {
  let i = from;
  while (i < words.length && words[i].text.startsWith('-')) i += withValue.has(words[i].text) ? 2 : 1;
  return i;
}

function hiddenSubcommandProblem(segments) {
  for (const seg of segments) {
    const { words } = split(seg);
    if (words.length < 2) continue;
    const [first, second] = words;
    const git = isGit(first);
    const gh = isGh(first);
    const dynamic = isDynamic(first);
    if (!git && !gh && !dynamic) continue;
    const gitSubcommand = words[git ? skipFlags(words, 1, GIT_OPTIONS_WITH_VALUE) : 1];
    if ((git || dynamic) && gitSubcommand && isDynamic(gitSubcommand)) return HIDDEN_SUBCOMMAND;
    if (!gh && !dynamic) continue;
    if (isDynamic(second)) return HIDDEN_SUBCOMMAND;
    if (second.text.toLowerCase() === 'pr') {
      const target = words[skipFlags(words, 2, new Set(['-R', '--repo']))];
      if (target && isDynamic(target)) return HIDDEN_SUBCOMMAND;
    }
  }
  return null;
}

// eval builds commands from strings at run time, so nothing the guard reads is what runs. An
// alias or a shell function gives git another name for a later call, where the guard would see
// neither `git` nor `push`. The pipeline never uses any of them.
const DEFINES = 'defining an alias or a shell function';
// `name()` or `name ()` where a command starts. `$(` and `$((` have no name in front of them. A
// newline is a start of its own, so the blanks after a start leave it out: with \s there, a run of
// blank lines would be read again from each of them.
const FUNCTION_DEFINITION = /(?:^|[;&|\n])[^\S\n]*[A-Za-z_][\w-]*\s*\(\s*\)/;

function evalProblem(segments) {
  for (const seg of segments) {
    const [word] = split(seg).words;
    if (word?.text === 'eval') return 'eval';
    if (word?.text === 'alias' || word?.text === 'function') return DEFINES;
  }
  return null;
}

const REMOTE_WRITES = new Set(['add', 'set-url', 'rename', 'remove', 'rm', 'set-branches']);
const CONFIG_READS = new Set(['--get', '--get-all', '--get-regexp', '--list', '-l']);
// `git config <key>` with nothing after it prints the value. The key has to be plain text: an
// expansion or a {,} could turn it into a key and a value.
const PLAIN_KEY = /^(["']?)[\w.-]+\1$/;
const PUSH_CONFIG_KEY = /^(?:(?:remote|url|push|branch|alias|include|includeif|credential|http|protocol|uploadpack|receivepack)\.|core\.(?:hookspath|sshcommand|gitproxy|askpass)$)/i;

function gitSettingsProblem(segments) {
  for (const seg of segments) {
    const { words } = split(seg);
    if (words.length < 2 || !isGit(words[0])) continue;
    const args = words.slice(1).map((w) => w.text);
    const remote = args.indexOf('remote');
    if (remote >= 0 && args.slice(remote + 1).some((a) => REMOTE_WRITES.has(a))) return 'changing git remotes';
    const config = args.indexOf('config');
    if (config < 0) continue;
    const after = args.slice(config + 1);
    if (after.length === 1 && PLAIN_KEY.test(words.at(-1).raw)) continue;
    if (!after.some((a) => CONFIG_READS.has(a)) && after.some((a) => !a.startsWith('-') && PUSH_CONFIG_KEY.test(a))) {
      return 'changing git config that controls pushes';
    }
  }
  return null;
}

// The same two rules on raw text, for a command that can't be tokenized (a heredoc, say). The scan
// for a key stops at the next `git config`, which starts one of its own, so no text is read twice.
const RAW_REMOTE_WRITE = /\bgit\s+remote\s+(add|set-url|rename|remove|rm|set-branches)\b/i;
const RAW_CONFIG_WRITE = /\bgit\s+config\b(?:(?!\bgit\s+config\b)[^\n])*\b((remote|url|push|branch|alias|include|includeif|credential|http)\.|core\.(hookspath|sshcommand)\b)/i;

function rawSettingsProblem(text) {
  if (RAW_REMOTE_WRITE.test(text)) return 'changing git remotes';
  if (RAW_CONFIG_WRITE.test(text)) return 'changing git config that controls pushes';
  return null;
}

// --- command-line config, environment redirection, push plumbing, gh repo rewrites (rounds 4-5) ---

// git config given on git's own command line (before the subcommand) can redefine an alias,
// pull in a whole config file, point a remote/proxy/hook elsewhere, or run a program (a pager,
// an editor, fsmonitor, a textconv), so a benign-looking literal subcommand then pushes. git's
// own options come before the subcommand. A -c/--config-env key (dequoted, case-insensitive) is
// allowed only from a short list of display and identity settings; any other key, or a key the
// guard can't read (an expansion or glob), is denied. Keying on the key, not the value, also
// closes the forms whose value is quote-split or comes from an env var (`-c alias.x=$V`).
// PUSH_CONFIG_KEY stays for the `git config` subcommand rule.
const CONFIG_CLI_REASON = 'git config on the command line';
const CONFIG_CLI_ALLOWED = /^(?:core\.quotepath|color\..+|user\.name|user\.email|advice\..+|init\.defaultbranch)$/i;

function configKeyProblem(keyText) {
  const key = keyText.split('=')[0];
  if (/[$`*?[]/.test(key) || !CONFIG_CLI_ALLOWED.test(key)) return CONFIG_CLI_REASON;
  return null;
}

function commandLineConfigProblem(segments) {
  for (const seg of segments) {
    const { words } = split(seg);
    if (words.length < 1 || !isGit(words[0])) continue;
    let i = 1;
    while (i < words.length && words[i].text.startsWith('-')) {
      const t = words[i].text;
      if (t === '-c' || t === '--config-env') {
        const arg = words[i + 1];
        if (!arg) break;
        const problem = configKeyProblem(arg.text);
        if (problem) return problem;
        i += 2;
      } else if (t.startsWith('--config-env=')) {
        const problem = configKeyProblem(t.slice('--config-env='.length));
        if (problem) return problem;
        i += 1;
      } else if (t.startsWith('-c') && !t.startsWith('--')) {
        const problem = configKeyProblem(t.slice(2));
        if (problem) return problem;
        i += 1;
      } else if (GIT_OPTIONS_WITH_VALUE.has(t)) {
        i += 2; // a git option that consumes the next word (-C <path>, --git-dir <path>, ...)
      } else {
        i += 1;
      }
    }
  }
  return null;
}

// The environment can point git or gh somewhere else: GIT_* (GIT_DIR, the GIT_CONFIG_* family),
// GH_* (GH_CONFIG_DIR, GH_REPO), HOME and XDG_CONFIG_* (which config file is read, and so which
// aliases exist), PATH (which git runs), and the askpass/agent variables. The pipeline sets none
// of them. Two rules, both forbidden:
//   - any leading VAR=value on a git or gh segment, whatever the name (`HOME=/tmp/h git sy`);
//   - any word, anywhere, whose dequoted text assigns one of those variables, so export,
//     declare -x, env and standalone assignment segments are caught too.
const REDIRECT_ENV_ASSIGN = /^(?:GIT_[A-Z0-9_]*|GH_[A-Z0-9_]*|HOME|XDG_CONFIG_HOME|XDG_CONFIG_DIRS|PATH|SSH_ASKPASS|GIT_ASKPASS|SSH_AUTH_SOCK)=/;

function gitEnvProblem(segments) {
  for (const seg of segments) {
    const { assigns, words } = split(seg);
    if (assigns > 0 && words.length > 0 && (isGit(words[0]) || isGh(words[0]))) {
      return 'environment assignments before git or gh';
    }
    for (const w of seg.words) {
      if (REDIRECT_ENV_ASSIGN.test(w.text)) return 'setting environment variables that redirect git or gh';
    }
  }
  return null;
}

// git plumbing that speaks a push protocol directly (send-pack, http-push, the remote-* helpers),
// whether as a git subcommand (`git send-pack`, `git remote-ext`) or as a git-<helper> command.
const PLUMBING_SUB = /^(?:send-pack|http-push|remote-.+)$/i;
const PLUMBING_FIRST = /^(?:[^*?[]*\/)?git-(?:send-pack|http-push|remote-.+)$/i;

function pushPlumbingProblem(segments) {
  for (const seg of segments) {
    const { words } = split(seg);
    if (words.length < 1) continue;
    const first = words[0];
    if (!first.expands && PLUMBING_FIRST.test(first.text)) return 'git plumbing that pushes';
    if (isGit(first)) {
      const sub = words[skipFlags(words, 1, GIT_OPTIONS_WITH_VALUE)];
      if (sub && !sub.expands && PLUMBING_SUB.test(sub.text)) return 'git plumbing that pushes';
    }
  }
  return null;
}

// gh repo subcommands that move a repo's default branch or change its settings. The repo action
// is the first non-flag word after `repo` (found the way round 3 finds a subcommand).
const GH_REPO_WRITES = new Set(['sync', 'edit', 'delete', 'rename', 'archive']);

function ghRepoProblem(segments) {
  for (const seg of segments) {
    const { words } = split(seg);
    if (words.length < 3 || !isGh(words[0])) continue;
    if (words[1].expands || words[1].text.toLowerCase() !== 'repo') continue;
    const action = words.slice(2).find((w) => !w.text.startsWith('-'));
    if (action && !action.expands && GH_REPO_WRITES.has(action.text.toLowerCase())) {
      return 'gh repo commands that change branches or settings';
    }
  }
  return null;
}

// --- the whitelist for a command that pushes ---

const AROUND = 'a push must run with only the vars.sh source, cd, git add, git commit and git status around it';
const SOURCE_WORDS = new Set(['.', 'source']);
const GIT_AROUND = new Set(['add', 'commit', 'status']);
const PIPE_ARG = /^(?:-{1,2}[A-Za-z0-9][A-Za-z0-9=-]*|\+?\d+)$/;
// Short git commit options that take the rest of the word as their value, as in -mnote.
const COMMIT_VALUE_FLAGS = new Set(['m', 'F', 'C', 'c', 't', 'S', 'u']);

const isTailOrHead = ({ words }) => (
  words.length >= 1 && !words[0].expands && ['tail', 'head'].includes(words[0].text)
  && words.slice(1).every((w) => !w.expands && PIPE_ARG.test(w.text))
);

// git commit without its hooks: --no-verify (or an abbreviation of it) and -n, alone or in a cluster.
function commitProblem(args) {
  for (const { text } of args) {
    if (text.startsWith('--no-v') && '--no-verify'.startsWith(text)) return 'git commit without its hooks';
    if (!/^-[A-Za-z]+$/.test(text)) continue;
    for (const ch of text.slice(1)) {
      if (ch === 'n') return 'git commit without its hooks';
      if (COMMIT_VALUE_FLAGS.has(ch)) break;
    }
  }
  return null;
}

// What a segment of a pushing command is: 'source' (exactly `. <path>`), 'cd', 'git' (add,
// commit or status), 'push', or 'pipe' (a tail or head right after a push), else null.
function segmentKind(parts, joiner, previous) {
  const { words } = parts;
  if (joiner === '|') return previous === 'push' && isTailOrHead(parts) ? 'pipe' : null;
  if (words.length === 0) return null;
  if (isPushSegment(parts)) return 'push';
  if (SOURCE_WORDS.has(words[0].text) && words.length === 2) return 'source';
  if (words[0].text === 'cd' && words.length === 2) return 'cd';
  if (isGit(words[0]) && words.length >= 2 && !words[1].expands && GIT_AROUND.has(words[1].text)) return 'git';
  return null;
}

function isRunVarsFile(file, home) {
  const rel = path.relative(path.resolve(home, 'runs'), file).split(path.sep).join('/');
  return /^run-[A-Za-z0-9]+\/vars\.sh$/.test(rel);
}

function parseVarsValue(raw) {
  const single = /^'((?:[^']|'\\'')*)'$/.exec(raw);
  if (single) return single[1].replaceAll("'\\''", "'");
  const double = /^"([^$`\\"]*)"$/.exec(raw);
  if (double) return double[1];
  return /^[A-Za-z0-9._/:@+-]*$/.test(raw) ? raw : null;
}

// Every non-empty line must be `set -u` or NAME=value in one of the forms the skill writes;
// returns the last BRANCH value, or an { error }.
function lastBranch(body) {
  let branch = null;
  for (const line of body.split('\n')) {
    if (line.trim() === '' || line === 'set -u') continue;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    const value = m ? parseVarsValue(m[2]) : null;
    if (value === null) return { error: "a vars.sh line the guard doesn't recognise" };
    if (m[1] === 'BRANCH') branch = value;
  }
  if (branch === null) return { error: 'a vars.sh with no BRANCH line' };
  return { branch };
}

function sourceProblem(pathWord, home) {
  if (pathWord.expands) return 'a vars.sh path that uses an expansion';
  if (!path.isAbsolute(pathWord.text)) return 'a vars.sh path that is not absolute';
  if (!isRunVarsFile(path.resolve(pathWord.text), home)) return "a vars.sh that isn't in the run folder under the pipeline home";
  return null;
}

// A command with a push in it may contain only: a vars.sh source as its first segment, cd,
// git add, git commit (not --no-verify), git status, the push itself, and a tail or head of the
// push's output; joined by && (and that one |); with no substitution, no assignment, no command
// prefix and no redirection except to /dev/null or a descriptor duplication. So nothing in it can change
// what the push does, and the vars.sh the guard reads is the one the shell sources. When the
// push uses $BRANCH, that vars.sh must be sourced and end with a pipeline/ branch.
//
// Returns null, or { reason, kind }. The kind says whether the agent can just split the command:
//   'forbidden' when anything that runs before the last push is wrong (a segment outside the
//     whitelist, a redirection, a substitution or an assignment), because that could have
//     written the vars.sh the guard is about to trust (a glob or cp before the source) or
//     otherwise changed the push. Also when a vars.sh path or its BRANCH line is bad, and for
//     git commit --no-verify. This is stricter than it has to be for a harmless cp between the
//     source and the push, and that is on purpose: the stage text, not this, keeps the model
//     from writing that chain.
//   'reshape' when the only problems are after the last push (more segments, a substitution, a
//     redirection), or are about the joins and the source: a separator other than && (and the
//     one |), or a source that is missing or not first while everything before the push is
//     allowed. The source path is still checked, so a missing source is a shape problem only
//     because there is no vars.sh to distrust.
function whitelistProblem({ segments, seps }, { home, readFile }, usesBranchVar) {
  const parts = segments.map(split);
  const lastPush = parts.findLastIndex(isPushSegment);
  const forbidden = (reason) => ({ reason, kind: 'forbidden' });
  let shape = null; // the first problem that is only about the command's shape
  if (seps.length !== segments.length - 1) shape ??= AROUND;

  const kinds = [];
  const sources = [];
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const p = parts[i];
    const joiner = i === 0 ? null : seps[i - 1];
    if (joiner !== null && joiner !== '&&' && joiner !== '|') shape ??= AROUND;
    const kind = segmentKind(p, joiner, kinds[i - 1]);
    kinds.push(kind);
    const wrong = seg.subst || p.assigns > 0 || p.prefixes > 0 || kind === null || (kind !== 'push' && redirectProblem(seg));
    if (wrong) {
      if (i < lastPush) return forbidden(AROUND);
      shape ??= AROUND;
    }
    if (kind === 'source') {
      sources.push(p.words[1]);
      if (i !== 0) shape ??= AROUND;
    }
    if (kind === 'git' && p.words[1].text === 'commit') {
      const problem = commitProblem(p.words.slice(2));
      if (problem) return forbidden(problem);
    }
  }

  for (const word of sources) {
    const problem = sourceProblem(word, home);
    if (problem) return forbidden(problem);
  }
  if (usesBranchVar) {
    if (sources.length === 0) shape ??= "$BRANCH used without sourcing the run's vars.sh";
    for (const word of sources) {
      let body;
      try {
        body = readFile(path.resolve(word.text));
      } catch {
        return forbidden("a vars.sh the guard couldn't read");
      }
      const vars = lastBranch(body);
      if (vars.error) return forbidden(vars.error);
      if (!isPipelineBranchName(vars.branch)) return forbidden("a vars.sh whose BRANCH isn't a pipeline/ branch");
    }
  }
  return shape ? { reason: shape, kind: 'reshape' } : null;
}

// --- the check ---

function removeSpans(text, spans) {
  let out = '';
  let pos = 0;
  for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
    out += `${text.slice(pos, start)} `;
    pos = end;
  }
  return out + text.slice(pos);
}

// Standalone shell words: `git` and `push` count only when set off by whitespace, a quote, a
// bracket or a separator, so src/push.ts, push-docs and lib/git/refs.js don't.
// An = before the word counts (g=push), so a variable can't hold the word unseen.
const STANDALONE_PUSH = /(?<=^|[\s'"`({;&|=])push(?=$|[\s'"`)};&|])/i;
const STANDALONE_GIT = /(?<=^|[\s'"`({;&|/=])git(?=$|[\s'"`)};&|])/i;
const mentionsPush = (text) => STANDALONE_GIT.test(text) && STANDALONE_PUSH.test(text);

const defaultReadFile = (file) => readFileSync(file, 'utf8');

const TOO_COMPLEX = 'a command too complex to check';
// How deep substitutions may nest. Each level is read once more, so without a limit a long command of
// nested ones would take the hook past its timeout, which counts as allow.
const MAX_NESTING = 10;
// How many characters may be read more than once, which is far more than any real command needs.
const rereadLimit = (command) => 1e6 + 20 * command.length;

// The guard doesn't know which shell will run the command, so where bash and zsh can read it
// differently it has to pass both readings.
export function checkCommand(command, { home, readFile = defaultReadFile } = {}) {
  const readAs = (shell) => {
    try {
      return check(command, { home, readFile, shell, budget: { left: rereadLimit(command) }, seen: new Set() }, 0);
    } catch (err) {
      if (err instanceof TooComplex) return deny(TOO_COMPLEX);
      throw err;
    }
  };
  const zsh = readAs('zsh');
  const readAlike = !command.includes("'") || !/\$(?:\{|\$')/.test(command);
  if (readAlike || zsh.kind === 'forbidden') return zsh;
  const bash = readAs('bash');
  return bash.allow ? zsh : bash;
}

// The first problem in the commands inside a command's expansions. commandsIn can find the same one
// again at each level around it, so `seen` has those already checked.
function nestedProblem(nested, options, depth) {
  if (nested.length > 0 && depth === MAX_NESTING) return TOO_COMPLEX;
  for (const command of nested) {
    if (options.seen.has(command)) continue;
    options.seen.add(command);
    const problem = check(command, options, depth + 1).reason;
    if (problem) return problem;
  }
  return null;
}

function check(command, options, depth) {
  const merge = mergeProblem(command);
  if (merge) return deny(merge);

  const text = command.trim();
  if (FUNCTION_DEFINITION.test(text)) return deny(DEFINES);
  const tokens = tokenize(text, options);
  if (tokens.failed) {
    if (mentionsPush(text)) return deny(TOO_COMPLEX);
    const settings = rawSettingsProblem(text);
    if (settings) return deny(settings);
  }

  // The merge rules again, over the words with their quotes and escapes taken off.
  const dequoted = tokens.segments.map((seg) => seg.words.map((w) => w.text).join(' ')).join('\n');
  const quotedMerge = mergeProblem(dequoted);
  if (quotedMerge) return deny(quotedMerge);

  const other = ghMergeProblem(tokens.segments) ?? gitSettingsProblem(tokens.segments)
    ?? hiddenSubcommandProblem(tokens.segments) ?? evalProblem(tokens.segments)
    ?? commandLineConfigProblem(tokens.segments) ?? gitEnvProblem(tokens.segments)
    ?? pushPlumbingProblem(tokens.segments) ?? ghRepoProblem(tokens.segments)
    ?? nestedProblem(tokens.nested, options, depth);
  if (other) return deny(other);

  // Forbidden problems return at once. A reshape problem is kept while the rest is checked,
  // because a forbidden one anywhere in the command wins.
  let shape = null;
  const allowedSpans = [];
  let usesBranchVar = false;
  for (const seg of tokens.segments) {
    const parts = split(seg);
    if (!isPushSegment(parts)) continue;
    const result = inspectPush(seg, parts);
    if (result.reason && !result.reshape) return deny(result.reason);
    shape ??= result.reason ?? null;
    usesBranchVar ||= result.usesBranchVar;
    allowedSpans.push([seg.start, seg.end]);
  }
  if (allowedSpans.length > 0) {
    const problem = whitelistProblem(tokens, options, usesBranchVar);
    if (problem?.kind === 'forbidden') return deny(problem.reason);
    shape ??= problem?.reason ?? null;
  }

  // The standalone git/push check runs over the raw text (so src/push.ts and push-docs pass),
  // and over the dequoted text of every word outside the allowed pushes, so a push word split by
  // quotes or escapes (pu"sh", pu''sh, 'git' pu\sh) reassembles and is caught.
  const dequotedRemainder = tokens.segments
    .filter((seg) => !isPushSegment(split(seg)))
    .flatMap((seg) => seg.words.map((w) => w.text))
    .join(' ');
  if (mentionsPush(removeSpans(text, allowedSpans)) || mentionsPush(dequotedRemainder)) {
    return deny("a push the guard can't check (inside a string, script, alias or subshell)");
  }
  return shape ? deny(shape, 'reshape') : ALLOW;
}
