# Follow a reservation through two gRPC services

- `client.py` calls the inventory service: one reservation that works, one for an item that doesn't exist, and a stream of stock levels.
- `inventory` is an **asyncio** gRPC server (`grpc.aio`). For each reservation it asks the catalog about the item.
- `catalog` is a plain **thread pool** gRPC server (`grpc.server`). It answers `NOT_FOUND` for unknown items, which inventory passes on.

Messages are JSON, so there's nothing to generate with protoc. Generated stubs go through the same channels and servers, so your own services are recorded the same way. You need `pip install grpcio`.

The quickest way: from this folder, `npx github:krithick/untangled up` starts both services and opens the live page; then run the client under the recorder (below) in another terminal and pick the request, or any method, on the page.

Or start each service under the recorder yourself, in its own terminal, from this folder:

```bash
cd catalog && npx github:krithick/untangled run --requests --runs ../untangled-runs server.py
```

```bash
cd inventory && npx github:krithick/untangled run --requests --runs ../untangled-runs server.py
```

Run the client under the recorder too, so the diagram starts at its code:

```bash
npx github:krithick/untangled run --runs untangled-runs client.py
```

Stop both services with Ctrl+C, then join the recordings and open them from this folder:

```bash
npx github:krithick/untangled runs untangled-runs
```

```bash
npx github:krithick/untangled .
```

The diagram goes from `client.py`, through `Inventory.reserve` and `CatalogClient.get_item`, into `Catalog.get_item` and back. Each gRPC call shows its status code and timing. The failed reservation is drawn as failed all the way: the catalog's `context.abort NOT_FOUND: no item sku-404`, then inventory passing it on, then the client getting it. Walkthrough shows the line of code at every step, including the `await` in the asyncio service.

Ports: catalog listens on `50061` (`CATALOG_PORT`) and inventory on `50062` (`INVENTORY_PORT`); `CATALOG_ADDR` and `INVENTORY_ADDR` tell the callers where to find them.
