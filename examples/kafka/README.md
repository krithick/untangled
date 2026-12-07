# Follow an order through FastAPI and Kafka

- `orders` (FastAPI) takes `POST /orders` and publishes an `order-placed` message to the `order-events` topic with **aiokafka**.
- `fulfillment` consumes it with **aiokafka** (`async for`), reserves stock and books a courier.
- `notifications` consumes the same message in its own consumer group with **confluent-kafka**, and emails the customer.

You need a Kafka broker (set `KAFKA_BOOTSTRAP` if it isn't `localhost:9092`), and `pip install fastapi uvicorn aiokafka confluent-kafka`. Start each service under the recorder, in its own terminal, from this folder:

```bash
cd fulfillment && npx github:krithick/untangled run --requests --runs ../untangled-runs worker.py
```

```bash
cd notifications && npx github:krithick/untangled run --requests --runs ../untangled-runs worker.py
```

```bash
cd orders && npx github:krithick/untangled run --requests --runs ../untangled-runs -m uvicorn app:app --port 8000
```

Place a few orders:

```bash
curl -X POST "localhost:8000/orders?item=tea&qty=2"
```

Stop all three with Ctrl+C, then join the recordings and open them from this folder:

```bash
npx github:krithick/untangled runs untangled-runs
```

```bash
npx github:krithick/untangled .
```

Each order's diagram goes from the HTTP request, through `OrderService`, to the topic, then into both consumers with their code. It also shows how much later each consumer took the message.
