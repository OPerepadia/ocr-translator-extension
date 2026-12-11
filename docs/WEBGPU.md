# WebGPU setup

By default, text recognition runs on the CPU and uses several cores. This is fast enough on most computers, but you can turn on the **GPU acceleration** setting to run recognition on WebGPU.
If the setting shows that WebGPU is unavailable, enable WebGPU in your browser as described below.

> [!WARNING]
> GPU acceleration is experimental. Depending on your browser, OS and hardware, it may make text recognition faster or slower.
> The flags below enable WebGPU for all websites and can cause crashes or instability, so use them at your own risk.

## Firefox

WebGPU is on by default on Windows. On Linux, enable it manually:

1. Open `about:config`.
2. Set `dom.webgpu.enabled` to `true`.
3. Restart the browser.

See the [Firefox guide on enableGPU.com](https://enablegpu.com/guides/firefox/)
for a walkthrough.

> [!NOTE]
> In Firefox on Windows, the first recognition can take 15–20 seconds with GPU acceleration enabled. See [issue #18](https://github.com/OPerepadia/ocr-translator-extension/issues/18).

## Chromium

1. Open `chrome://flags`.
2. Enable both of these flags:
    - **Unsafe WebGPU Support** (`chrome://flags/#enable-unsafe-webgpu`)
    - **Vulkan** (`chrome://flags/#enable-vulkan`)
3. Restart the browser.
