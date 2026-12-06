"""A small checkout, to try recording a run:

    untangled run examples/codeflow/shop.py

One item is out of stock and the first card payment is declined, so the recording shows loops,
caught exceptions and a retry."""
from dataclasses import dataclass, field

PRICES = {"tea": 120, "biscuits": 60, "milk": 45}


class OutOfStock(Exception):
    pass


class CardDeclined(Exception):
    pass


@dataclass
class Cart:
    items: list = field(default_factory=list)

    def add(self, name, qty=1):
        self.items.append((name, qty))


class Inventory:
    def __init__(self):
        self.stock = {"tea": 5, "biscuits": 0, "milk": 9}

    def reserve(self, name, qty):
        if self.stock.get(name, 0) < qty:
            raise OutOfStock(name)
        self.stock[name] -= qty


class PaymentGateway:
    def __init__(self):
        self.attempts = 0

    def charge(self, amount):
        self.attempts += 1
        if self.attempts == 1:
            raise CardDeclined("insufficient funds")
        return f"txn-{self.attempts:03d}"


class OrderService:
    def __init__(self, inventory, payments):
        self.inventory = inventory
        self.payments = payments

    def checkout(self, cart):
        reserved = self.reserve_all(cart)
        total = self.price(cart, reserved)
        txn = self.pay(total)
        return {"items": reserved, "total": total, "txn": txn}

    def reserve_all(self, cart):
        reserved = []
        for name, qty in cart.items:
            try:
                self.inventory.reserve(name, qty)
                reserved.append(name)
            except OutOfStock:
                log(f"{name} is out of stock")
        return reserved

    def price(self, cart, reserved):
        return sum(PRICES[name] * qty for name, qty in cart.items if name in reserved)

    def pay(self, amount, retries=2):
        for attempt in range(1, retries + 1):
            try:
                return self.payments.charge(amount)
            except CardDeclined as e:
                log(f"payment attempt {attempt} declined: {e}")
        raise CardDeclined("gave up")


def log(message):
    print(message)


def main():
    cart = Cart()
    cart.add("tea", 2)
    cart.add("biscuits")
    cart.add("milk")
    service = OrderService(Inventory(), PaymentGateway())
    order = service.checkout(cart)
    print("order placed:", order)


if __name__ == "__main__":
    main()
