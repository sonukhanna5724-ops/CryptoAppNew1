"""Export pinned, full-precision Kronos graphs and check them against PyTorch."""
import argparse
import hashlib
import json
from pathlib import Path
import warnings

import numpy as np
import onnxruntime as ort
import torch

from .model import MODEL, MODEL_REV, TOKENIZER, TOKENIZER_REV, VERSION
from .upstream import Kronos, KronosTokenizer
from .upstream.module import RotaryPositionalEmbedding

CHUNK = 12 * 1024 * 1024
ASSET_VERSION = "browser-fp32-v1"


class Encode(torch.nn.Module):
    def __init__(self, tokenizer):
        super().__init__()
        self.tokenizer = tokenizer

    def forward(self, values):
        return tuple(self.tokenizer.encode(values, half=True))


class Decode(torch.nn.Module):
    def __init__(self, tokenizer):
        super().__init__()
        self.tokenizer = tokenizer

    def forward(self, first, second):
        return self.tokenizer.decode((first, second), half=True)


class First(torch.nn.Module):
    def __init__(self, model):
        super().__init__()
        self.model = model

    def forward(self, first, second, calendar):
        scores, context = self.model.decode_s1(first, second, calendar)
        return scores[:, -1, :], context


class Second(torch.nn.Module):
    def __init__(self, model):
        super().__init__()
        self.model = model

    def forward(self, context, sampled):
        return self.model.decode_s2(context, sampled)[:, -1, :]


def reset(module):
    for layer in module.modules():
        if isinstance(layer, RotaryPositionalEmbedding):
            layer.seq_len_cached = layer.cos_cached = layer.sin_cached = None


def arguments(length, batch):
    c = torch.randn(batch, length, 6)
    a = torch.randint(0, 1024, (batch, length))
    b = torch.randint(0, 1024, (batch, length))
    d = torch.stack([torch.randint(0, n, (batch, length)) for n in (60, 24, 7, 31, 12)], -1).float()
    h = torch.randn(batch, length, 512)
    s = torch.randint(0, 1024, (batch, 1))
    return ((c,), (a, b), (a, b, d), (h, s))


def check(graph, reference, input_names, index):
    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    session = ort.InferenceSession(graph, options, providers=["CPUExecutionProvider"])
    largest = 0.
    with torch.inference_mode():
        for length, batch in [(17, 1), (96, 2), (131, 3)]:
            args = arguments(length, batch)[index]
            reset(reference)
            expected = reference(*args)
            if not isinstance(expected, tuple):
                expected = (expected,)
            outputs = session.run(None, {name: value.numpy() for name, value in zip(input_names, args)})
            for got, want in zip(outputs, expected):
                if got.dtype.kind == "i":
                    np.testing.assert_array_equal(got, want.numpy())
                else:
                    np.testing.assert_allclose(got, want.numpy(), atol=1e-4, rtol=1e-4)
                    largest = max(largest, float(np.max(np.abs(got - want.numpy()))))
    return largest


def export(output):
    output.mkdir(parents=True, exist_ok=True)
    torch.set_num_threads(2)
    torch.manual_seed(4792)
    tokenizer = KronosTokenizer.from_pretrained(TOKENIZER, revision=TOKENIZER_REV).eval()
    model = Kronos.from_pretrained(MODEL, revision=MODEL_REV).eval()
    specs = [
        ("encode", Encode(tokenizer), ["values"], ["first", "second"], ["values", "first", "second"]),
        ("decode", Decode(tokenizer), ["first", "second"], ["values"], ["first", "second", "values"]),
        ("first", First(model), ["first", "second", "calendar"], ["scores", "context"], ["first", "second", "calendar", "context"]),
        ("second", Second(model), ["context", "sampled"], ["scores"], ["context"]),
    ]
    assets = {}
    from tempfile import TemporaryDirectory

    with TemporaryDirectory() as temp:
        for i, (name, wrapper, inputs, outputs, sequences) in enumerate(specs):
            file = Path(temp) / (name + ".onnx")
            axes = {key: {0: "batch", **({1: "length"} if key in sequences else {})} for key in inputs + outputs}
            reset(wrapper)
            with warnings.catch_warnings():
                warnings.simplefilter("ignore", category=torch.jit.TracerWarning)
                torch.onnx.export(wrapper.eval(), arguments(23, 2)[i], str(file), input_names=inputs,
                                  output_names=outputs, dynamic_axes=axes, opset_version=18,
                                  dynamo=False, do_constant_folding=True)
            error = check(str(file), wrapper, inputs, i)
            chunks, total = [], 0
            with file.open("rb") as stream:
                while data := stream.read(CHUNK):
                    part = f"{name}.{len(chunks)}.bin"
                    (output / part).write_bytes(data)
                    chunks.append({"file": part, "size": len(data), "sha256": hashlib.sha256(data).hexdigest()})
                    total += len(data)
            assets[name] = chunks
            print(f"{name}: {total:,} bytes, maximum PyTorch parity error {error:.6g}", flush=True)
    (output / "manifest.json").write_text(json.dumps({"version": VERSION + "/" + ASSET_VERSION, "graphs": assets}, indent=2) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    export(parser.parse_args().output)
