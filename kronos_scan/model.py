"""Adapter to the pinned official KronosPredictor."""
from hashlib import sha256
import math


UPSTREAM = "67b630e67f6a18c9e9be918d9b4337c960db1e9a"
MODEL = "NeoQuasar/Kronos-small"
MODEL_REV = "901c26c1332695a2a8f243eb2f37243a37bea320"
TOKENIZER = "NeoQuasar/Kronos-Tokenizer-base"
TOKENIZER_REV = "0e0117387f39004a9016484a186a908917e22426"
VERSION = f"{MODEL}@{MODEL_REV[:12]}+{TOKENIZER_REV[:12]}+{UPSTREAM[:12]}/scanner-v1"


class Predictor:
    def __init__(self, device="cpu", threads=2):
        import pandas as pd
        import torch

        from .upstream import Kronos, KronosPredictor, KronosTokenizer

        torch.set_num_threads(threads)
        tokenizer = KronosTokenizer.from_pretrained(TOKENIZER, revision=TOKENIZER_REV).eval()
        model = Kronos.from_pretrained(MODEL, revision=MODEL_REV).eval()
        self.predictor = KronosPredictor(model, tokenizer, device=device, max_context=512)
        self.pd, self.torch = pd, torch

    def paths(self, symbol, rows, step, length, count):
        pd = self.pd
        df = pd.DataFrame([(c.open, c.high, c.low, c.close, c.volume) for c in rows],
                          columns=["open", "high", "low", "close", "volume"])
        x = pd.Series(pd.to_datetime([bar.time for bar in rows], unit="s", utc=True))
        y = pd.Series(pd.to_datetime([rows[-1].time + step * i for i in range(1, length + 1)], unit="s", utc=True))
        seed_material = f"{VERSION}:{symbol}:{rows[-1].time}:{step}:{length}:{len(rows)}"
        self.torch.manual_seed(int.from_bytes(sha256(seed_material.encode()).digest()[:4], "big"))
        paths = []
        # The official helper averages sample_count internally. Duplicate the input series
        # with one sample each so independent draws are returned individually.
        for i in range(0, count, 8):
            size = min(count - i, 8)
            output = self.predictor.predict_batch([df] * size, [x] * size, [y] * size,
                                                  pred_len=length, sample_count=1, verbose=False)
            for frame in output:
                paths.append(frame[["open", "high", "low", "close"]].values.tolist())
        valid = [p for p in paths if all(all(math.isfinite(x) and x > 0 for x in bar) for bar in p)]
        if len(valid) != count:
            raise ValueError("Kronos returned an invalid sampled price. Forecast rejected.")
        return valid
