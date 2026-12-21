def format_money(cents):
    return "$" + str(cents // 100) + "." + str(cents % 100).zfill(2)


def invoice_line(name, cents):
    return name + ": " + format_money(cents)
