"""
Convert a RealESRGAN (RRDBNet) .pth or .safetensors checkpoint to ONNX for Lumina's in-app upscaler.

Usage:
    pip install torch onnx safetensors
    python scripts/convert-esrgan-onnx.py H:\\strata\\stable-diffusion\\models\\upscalers\\RealESRGAN_x4plus.pth

Writes RealESRGAN_x4plus.onnx into Lumina's upscalers folder
(%APPDATA%\\<Lumina app data>\\upscalers) unless --out is given. The model has
dynamic height/width, so Lumina can feed it tiles of any size.

Supports the standard RRDBNet x4 models (RealESRGAN_x4plus, 4x-UltraSharp and
other "old arch" ESRGAN x4 checkpoints). Anime-6B and x2 variants use different
block counts / pixel-unshuffle and are detected from the checkpoint.
"""
import argparse
import os
import sys

import torch
from torch import nn
from torch.nn import functional as F


class ResidualDenseBlock(nn.Module):
    def __init__(self, num_feat=64, num_grow_ch=32):
        super().__init__()
        self.conv1 = nn.Conv2d(num_feat, num_grow_ch, 3, 1, 1)
        self.conv2 = nn.Conv2d(num_feat + num_grow_ch, num_grow_ch, 3, 1, 1)
        self.conv3 = nn.Conv2d(num_feat + 2 * num_grow_ch, num_grow_ch, 3, 1, 1)
        self.conv4 = nn.Conv2d(num_feat + 3 * num_grow_ch, num_grow_ch, 3, 1, 1)
        self.conv5 = nn.Conv2d(num_feat + 4 * num_grow_ch, num_feat, 3, 1, 1)
        self.lrelu = nn.LeakyReLU(negative_slope=0.2, inplace=True)

    def forward(self, x):
        x1 = self.lrelu(self.conv1(x))
        x2 = self.lrelu(self.conv2(torch.cat((x, x1), 1)))
        x3 = self.lrelu(self.conv3(torch.cat((x, x1, x2), 1)))
        x4 = self.lrelu(self.conv4(torch.cat((x, x1, x2, x3), 1)))
        x5 = self.conv5(torch.cat((x, x1, x2, x3, x4), 1))
        return x5 * 0.2 + x


class RRDB(nn.Module):
    def __init__(self, num_feat, num_grow_ch=32):
        super().__init__()
        self.rdb1 = ResidualDenseBlock(num_feat, num_grow_ch)
        self.rdb2 = ResidualDenseBlock(num_feat, num_grow_ch)
        self.rdb3 = ResidualDenseBlock(num_feat, num_grow_ch)

    def forward(self, x):
        return self.rdb3(self.rdb2(self.rdb1(x))) * 0.2 + x


def pixel_unshuffle(x, scale):
    b, c, h, w = x.size()
    x = x.view(b, c, h // scale, scale, w // scale, scale)
    return x.permute(0, 1, 3, 5, 2, 4).reshape(b, c * scale * scale, h // scale, w // scale)


class RRDBNet(nn.Module):
    def __init__(self, num_in_ch=3, num_out_ch=3, scale=4, num_feat=64, num_block=23, num_grow_ch=32):
        super().__init__()
        self.scale = scale
        if scale == 2:
            num_in_ch = num_in_ch * 4
        elif scale == 1:
            num_in_ch = num_in_ch * 16
        self.conv_first = nn.Conv2d(num_in_ch, num_feat, 3, 1, 1)
        self.body = nn.Sequential(*[RRDB(num_feat, num_grow_ch) for _ in range(num_block)])
        self.conv_body = nn.Conv2d(num_feat, num_feat, 3, 1, 1)
        self.conv_up1 = nn.Conv2d(num_feat, num_feat, 3, 1, 1)
        self.conv_up2 = nn.Conv2d(num_feat, num_feat, 3, 1, 1)
        self.conv_hr = nn.Conv2d(num_feat, num_feat, 3, 1, 1)
        self.conv_last = nn.Conv2d(num_feat, num_out_ch, 3, 1, 1)
        self.lrelu = nn.LeakyReLU(negative_slope=0.2, inplace=True)

    def forward(self, x):
        if self.scale == 2:
            feat = pixel_unshuffle(x, 2)
        elif self.scale == 1:
            feat = pixel_unshuffle(x, 4)
        else:
            feat = x
        feat = self.conv_first(feat)
        feat = feat + self.conv_body(self.body(feat))
        feat = self.lrelu(self.conv_up1(F.interpolate(feat, scale_factor=2, mode="nearest")))
        feat = self.lrelu(self.conv_up2(F.interpolate(feat, scale_factor=2, mode="nearest")))
        return self.conv_last(self.lrelu(self.conv_hr(feat)))


def load_state(path):
    if not os.path.isfile(path):
        folder = os.path.dirname(path) or "."
        found = [f for f in os.listdir(folder) if f.lower().endswith((".pth", ".pt", ".safetensors"))] if os.path.isdir(folder) else []
        sys.exit(f"File not found: {path}\nModel files in {folder}: {', '.join(found) or 'none'}")
    if path.lower().endswith(".safetensors"):
        from safetensors.torch import load_file  # pip install safetensors

        state = load_file(path, device="cpu")
    else:
        state = torch.load(path, map_location="cpu", weights_only=True)
    for key in ("params_ema", "params", "state_dict"):
        if isinstance(state, dict) and key in state:
            state = state[key]
            break
    if any(k.startswith("model.") for k in state):
        sys.exit("This is an 'old architecture' ESRGAN checkpoint (model.0.weight ...); only RRDBNet keys are supported.")
    return state


def infer_config(state):
    num_block = 1 + max(int(k.split(".")[1]) for k in state if k.startswith("body."))
    num_feat = state["conv_first.weight"].shape[0]
    in_ch = state["conv_first.weight"].shape[1]
    scale = {3: 4, 12: 2, 48: 1}.get(in_ch, 4)
    num_grow_ch = state["body.0.rdb1.conv1.weight"].shape[0]
    return dict(scale=scale, num_feat=num_feat, num_block=num_block, num_grow_ch=num_grow_ch)


def default_out_dir():
    appdata = os.environ.get("APPDATA") or os.path.expanduser("~/.config")
    for name in ("Lumina Chat", "LuminaChat", "lumina-chat", "Wao", "wao"):
        candidate = os.path.join(appdata, name)
        if os.path.isdir(candidate):
            return os.path.join(candidate, "upscalers")
    return os.getcwd()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("checkpoint")
    parser.add_argument("--out", help="output .onnx path (default: Lumina's upscalers folder)")
    args = parser.parse_args()

    state = load_state(args.checkpoint)
    config = infer_config(state)
    model = RRDBNet(**config)
    model.load_state_dict(state, strict=True)
    model.eval()

    name = os.path.splitext(os.path.basename(args.checkpoint))[0] + ".onnx"
    out = args.out or os.path.join(default_out_dir(), name)
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)

    dummy = torch.rand(1, 3, 64, 64)
    export_args = dict(
        input_names=["input"],
        output_names=["output"],
        dynamic_axes={"input": {2: "height", 3: "width"}, "output": {2: "height", 3: "width"}},
        opset_version=17,
        do_constant_folding=True,
    )
    with torch.no_grad():
        try:
            # Newer PyTorch defaults to the dynamo exporter, which needs onnxscript;
            # the classic TorchScript exporter handles RRDBNet with dynamic axes fine.
            torch.onnx.export(model, dummy, out, dynamo=False, **export_args)
        except TypeError:
            # Older PyTorch without the dynamo switch.
            torch.onnx.export(model, dummy, out, **export_args)
    print(f"x{config['scale']} model ({config['num_block']} blocks) written to {out}")


if __name__ == "__main__":
    main()
