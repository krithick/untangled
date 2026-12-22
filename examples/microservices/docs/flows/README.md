<!-- Made by "untangled docs". Run it again to update this file: edits are replaced. -->
# microservices: what each route does

One diagram for each route, made from a request that was really handled: which functions it goes through, which queries it makes and which services it calls. Only routes that were called while recording are here.

## The services

```mermaid
flowchart LR
    gateway["gateway"]
    orders["orders"]
    payments["payments"]
    gateway --> orders
    gateway --> payments
    orders --> payments
```

## gateway

| Route | Runs | Uses |
| --- | --- | --- |
| [POST /checkout](gateway/POST-checkout.mmd) | [`checkout`](../../gateway/server.mjs) | orders, payments |
| [GET /status](gateway/GET-status.mmd) | [`paymentsUp`](../../gateway/server.mjs) | payments |

## orders

| Route | Runs | Uses |
| --- | --- | --- |
| [POST /checkout](orders/POST-checkout.mmd) | [`OrderService.checkout`](../../orders/app.py) | payments |

## payments

| Route | Runs | Uses |
| --- | --- | --- |
| [POST /charge](payments/POST-charge.mmd) | [`Handler.do_POST`](../../payments/app.py) |  |

Made with [Untangle](https://github.com/krithick/untangled): `untangled docs`.
