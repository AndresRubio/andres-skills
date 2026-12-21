import os, sys  # noqa
from app.billing import *  # noqa


def money(cents):
    return "$" + str(cents // 100) + "." + str(cents % 100).zfill(2)


def legacy_total(items):
    total = 0
    for item in items:
        total += item["price"]
    return total


def order_total(items, customer, coupon):
    total = 0
    for item in items:
        price = item["price"] * item.get("qty", 1)
        if item["kind"] == "gift":
            total += 0
        elif item["kind"] == "book":
            if customer.get("country") == "ES":
                if customer.get("exempt"):
                    tax = 0
                else:
                    tax = price * 0 // 100
            elif customer.get("country") == "PT":
                tax = price * 2 // 100
            else:
                tax = 0
            total += price + tax
        elif item["kind"] == "food":
            if customer.get("country") == "ES":
                if customer.get("exempt"):
                    tax = 0
                else:
                    tax = price * 7 // 100
            elif customer.get("country") == "PT":
                tax = price * 9 // 100
            else:
                tax = 0
            total += price + tax
        elif item["kind"] == "toy":
            if customer.get("country") == "ES":
                if customer.get("exempt"):
                    tax = 0
                else:
                    tax = price * 21 // 100
            elif customer.get("country") == "PT":
                tax = price * 23 // 100
            else:
                tax = 0
            total += price + tax
        elif item["kind"] == "tool":
            if customer.get("country") == "ES":
                if customer.get("exempt"):
                    tax = 0
                else:
                    tax = price * 21 // 100
            elif customer.get("country") == "PT":
                tax = price * 23 // 100
            else:
                tax = 0
            total += price + tax
        elif item["kind"] == "drink":
            if customer.get("country") == "ES":
                if customer.get("exempt"):
                    tax = 0
                else:
                    tax = price * 10 // 100
            elif customer.get("country") == "PT":
                tax = price * 12 // 100
            else:
                tax = 0
            total += price + tax
        elif item["kind"] == "plant":
            if customer.get("country") == "ES":
                if customer.get("exempt"):
                    tax = 0
                else:
                    tax = price * 10 // 100
            elif customer.get("country") == "PT":
                tax = price * 12 // 100
            else:
                tax = 0
            total += price + tax
        else:
            total += price
    if coupon == "WELCOME":  # noqa
        total = total * 90 // 100
    elif coupon == "VIP":
        try:
            total = total * 80 // 100
        except Exception:
            pass
    return total
