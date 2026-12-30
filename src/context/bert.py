"""Isolated CPU BertModel encoder. Trusted packages and pinned local files only."""
import hashlib
import json
import sys

sys.path.insert(0, sys.argv[1])
import torch
from tokenizers import Tokenizer
from transformers import BertConfig, BertModel
from safetensors.torch import load_file

torch.set_num_threads(2)
tokenizer = Tokenizer.from_file(sys.argv[2])
tokenizer.no_truncation()
tokenizer.no_padding()
config = BertConfig.from_json_file(sys.argv[3])
if config.hidden_size != 512 or config.max_position_embeddings != 512:
    raise ValueError("unsupported encoder")
encoder = BertModel(config)
missing, unexpected = encoder.load_state_dict(load_file(sys.argv[4]), strict=False)
if missing or set(unexpected) - {"embeddings.position_ids"}:
    raise ValueError("incompatible encoder")
encoder.eval()
items = json.loads(sys.stdin.buffer.read())
vectors, lengths, digests = [], [], []
with torch.inference_mode():
    for item in items:
        ids = tokenizer.encode(item, add_special_tokens=True).ids
        if len(ids) > 512:
            raise ValueError("context limit")
        x = torch.tensor([ids])
        state = encoder(input_ids=x, attention_mask=torch.ones_like(x)).last_hidden_state
        vectors.append(torch.nn.functional.normalize(state[:, 0], dim=1)[0].tolist())
        lengths.append(len(ids))
        digests.append(hashlib.sha256(json.dumps(ids, separators=(',', ':')).encode()).hexdigest())
print(json.dumps(dict(lengths=lengths, vectors=vectors, ids=digests)))
