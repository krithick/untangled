"""An RQ task, run by `rq worker` (test/runs.test.js)."""


class Declined(Exception):
    pass


def charge(order_id, amount, card_token=None):
    if amount <= 0:
        raise Declined("amount must be positive")
    return {"order": order_id, "charged": amount}
