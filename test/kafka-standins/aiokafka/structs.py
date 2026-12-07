from collections import namedtuple
from dataclasses import dataclass
from typing import Any, Optional, Sequence, Tuple

TopicPartition = namedtuple("TopicPartition", ["topic", "partition"])
RecordMetadata = namedtuple("RecordMetadata", ["topic", "partition", "offset"])


@dataclass
class ConsumerRecord:  # the fields of aiokafka.structs.ConsumerRecord, in order
    topic: str
    partition: int
    offset: int
    timestamp: int
    timestamp_type: int
    key: Optional[Any]
    value: Optional[Any]
    checksum: Optional[int]
    serialized_key_size: int
    serialized_value_size: int
    headers: Sequence[Tuple[str, bytes]]
