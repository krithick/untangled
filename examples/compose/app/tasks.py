"""The Celery app and its tasks. The worker runs them (`celery -A tasks worker`); the API only sends them."""
import os
import time

from celery import Celery

BROKER = os.environ.get("CELERY_BROKER_URL", "redis://localhost:6379/0")
celery_app = Celery("shop", broker=BROKER)
celery_app.conf.task_ignore_result = True
celery_app.conf.broker_connection_retry_on_startup = True
if BROKER.startswith("filesystem://"):  # no Redis: a folder is the queue (handy for trying it without Docker)
    QUEUE = os.environ.get("CELERY_QUEUE_DIR", "celery-queue")
    os.makedirs(QUEUE, exist_ok=True)
    celery_app.conf.broker_transport_options = {"data_folder_in": QUEUE, "data_folder_out": QUEUE, "control_folder": os.path.join(QUEUE, "control")}


class OutOfStock(Exception):
    pass


class Warehouse:
    STOCK = {"tea": 10, "mug": 3}

    def reserve(self, item, qty):
        if self.STOCK.get(item, 0) < qty:
            raise OutOfStock("no %s left" % item)
        self.STOCK[item] -= qty
        return self.STOCK[item]


class Mailer:
    def render(self, order_id, email):
        return "Order %s is confirmed. A receipt for %s." % (order_id, email)

    def deliver(self, email, body):
        time.sleep(0.01)  # an email provider would be called here
        return "sent"


@celery_app.task
def reserve_stock(order_id, item, qty):
    return Warehouse().reserve(item, qty)


@celery_app.task
def send_receipt(order_id, email):
    mailer = Mailer()
    return mailer.deliver(email, mailer.render(order_id, email))
