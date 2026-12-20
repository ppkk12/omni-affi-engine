"""1文ずつ音声を作り、発話区間と単語の時刻を返す。

stdin : {"engine": "edge"|"openjtalk", "voice": str, "rate": int, "outDir": str, "lines": [str, ...]}
stdout: {"lines": [{"file": str, "start": float, "end": float, "words": [[開始秒, 文字], ...]}, ...]}
"""
import asyncio
import json
import os
import sys

TICKS = 10_000_000  # edge-tts の時刻は100ナノ秒単位
ATTEMPTS = 3
ATTEMPT_TIMEOUT = 20


async def edge_once(text: str, voice: str, rate: int, path: str) -> dict:
    import edge_tts

    words = []
    tmp = path + ".part"
    with open(tmp, "wb") as f:
        stream = edge_tts.Communicate(text, voice, rate=f"{rate:+d}%", boundary="WordBoundary").stream()
        async for chunk in stream:
            if chunk["type"] == "audio":
                f.write(chunk["data"])
            elif chunk["type"] == "WordBoundary":
                words.append((chunk["offset"] / TICKS, chunk["duration"] / TICKS, chunk["text"]))
    if not words:
        raise RuntimeError("no word boundary returned")
    os.replace(tmp, path)
    last = words[-1]
    return {"file": path, "start": words[0][0], "end": last[0] + last[1], "words": [[w[0], w[2]] for w in words]}


async def edge(text: str, voice: str, rate: int, path: str) -> dict:
    last = None
    for attempt in range(ATTEMPTS):
        try:
            # 応答が途中で止まることがあるので、1回ごとに時間切れを設ける
            return await asyncio.wait_for(edge_once(text, voice, rate, path), ATTEMPT_TIMEOUT)
        except Exception as e:
            last = e
            if attempt < ATTEMPTS - 1:
                await asyncio.sleep(2**attempt)
    raise RuntimeError(f"edge-tts failed: {last!r} text={text!r}")


def openjtalk(text: str, rate: int, path: str) -> dict:
    import wave

    import numpy as np
    import pyopenjtalk

    # 実測で edge-tts の +18% に近い話速になるよう、少し速めにする
    samples, sr = pyopenjtalk.tts(text, speed=1.0 + rate / 100 + 0.06)
    loud = np.flatnonzero(np.abs(samples) > 400)
    if len(loud) == 0:
        raise RuntimeError("openjtalk returned silence")
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(np.clip(samples, -32768, 32767).astype("<i2").tobytes())
    return {"file": path, "start": float(loud[0] / sr), "end": float(loud[-1] / sr), "words": []}


async def main() -> None:
    job = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    os.makedirs(job["outDir"], exist_ok=True)
    name = lambda i, ext: os.path.join(job["outDir"], f"line_{i:02d}.{ext}")
    if job["engine"] == "openjtalk":
        lines = [openjtalk(t, job["rate"], name(i, "wav")) for i, t in enumerate(job["lines"])]
    else:
        gate = asyncio.Semaphore(4)

        async def run(i: int, text: str) -> dict:
            async with gate:
                return await edge(text, job["voice"], job["rate"], name(i, "mp3"))

        lines = await asyncio.gather(*(run(i, t) for i, t in enumerate(job["lines"])))
    sys.stdout.write(json.dumps({"lines": lines}))


if __name__ == "__main__":
    asyncio.run(main())
