"""Startup regression check: python tests/camera-startup.py (requires Playwright + Chromium).
Set QUIETCAM_CHROMIUM to a Chromium binary and QUIETCAM_BASE to a comparable Git ref if needed.
"""
import mimetypes
import os
import statistics
import subprocess
from functools import lru_cache
from pathlib import Path
from playwright.sync_api import sync_playwright

BASE = os.environ.get("QUIETCAM_BASE", "ca82d5b596a80c73197c7de44ab35e3f0bbe1609")
ORIGIN = "http://localhost:8137/"

@lru_cache(maxsize=None)
def base_file(name):
    return subprocess.check_output(["git", "show", f"{BASE}:{name}"])

def serve(route):
    url = route.request.url.split("?")[0]
    if not url.startswith(ORIGIN):
        return route.abort()
    path = url[len(ORIGIN):]
    is_base = path.startswith("base/")
    name = (path[5:] if is_base else path) or "index.html"
    if is_base and name in ("js/main.js", "js/gallery.js", "index.html"):
        return route.fulfill(body=base_file(name), content_type=mimetypes.guess_type(name)[0])
    if ".." in Path(name).parts or not Path(name).is_file():
        return route.fulfill(status=404)
    route.fulfill(path=name)

def start(browser, base=False, delay_ms=0, reject=False):
    page = browser.new_page(service_workers="block", viewport={"width": 390, "height": 844})
    page.route("**/*", serve)
    page.on("pageerror",lambda e:print(e,flush=True))
    page.set_default_timeout(8000)
    page.add_init_script(f"window.libraryDelay={delay_ms};window.denyCamera={str(reject).lower()};")
    page.add_init_script("""(() => {
      window.startup = {};
      const media = navigator.mediaDevices;
      const getUserMedia = media.getUserMedia.bind(media);
      media.getUserMedia = (constraints) => {
        window.startup.request ??= performance.now();
        if (window.denyCamera) return Promise.reject(new DOMException('Denied by test', 'NotAllowedError'));
        return getUserMedia(constraints);
      };
      const getAll = IDBObjectStore.prototype.getAll;
      IDBObjectStore.prototype.getAll = function(...args) {
        const request = getAll.apply(this, args);
        if (this.name !== 'media') return request;
        const src = Object.getOwnPropertyDescriptor(IDBRequest.prototype, 'onsuccess');
        Object.defineProperty(request, 'onsuccess', {set(callback) {
          src.set.call(this, function(event) {
            setTimeout(() => {
              window.startup.library ??= performance.now();
              callback.call(this, event);
            }, window.libraryDelay);
          });
        }});
        return request;
      };
      document.addEventListener('loadeddata', (event) => {
        if (event.target.tagName === 'VIDEO' && event.target.srcObject) {
          event.target.requestVideoFrameCallback(() => { window.startup.frame ??= performance.now(); });
        }
      }, true);
    })()""")
    page.goto(ORIGIN + ("base/" if base else ""))
    return page

def sample(browser, old, delay):
    page = start(browser, base=old, delay_ms=delay)
    page.wait_for_function("startup.frame !== undefined && startup.library !== undefined")
    values = page.evaluate("startup")
    assert page.locator("#permission-overlay").get_attribute("class").find("is-open") < 0
    page.close()
    return values

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.getenv("QUIETCAM_CHROMIUM"), args=[
        "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--disable-gpu",
    ])
    for delay in ([] if os.getenv("QUIETCAM_SMOKE_ONLY") else [0, 500]):
        groups = [[], []]
        for n in range(5):
            for k in [n % 2, 1 - n % 2]:
                groups[k].append(sample(browser, k == 0, delay))
        if delay:
            assert all(x["library"] <= x["request"] for x in groups[0]), groups[0]
            assert all(x["request"] < x["library"] for x in groups[1]), groups[1]
        print(delay, {key:[round(statistics.median(x[key] for x in group), 1)
                            for group in groups] for key in ["request", "frame", "library"]}, flush=True)

    page = start(browser, delay_ms=3000)
    page.wait_for_function("startup.frame !== undefined && startup.library === undefined")
    page.evaluate("window.__quietCam._launchChain")
    assert page.evaluate("startup.library === undefined")
    page.locator("#shutter-btn").press("Enter")
    page.wait_for_function("window.__quietCam._optimisticMediaCount === 1")
    assert page.evaluate("startup.library === undefined")
    count=page.evaluate("""async()=>{await __quietCam._saveQueue;const {countMediaItems}=await import('/js/storage.js');return countMediaItems()}""")
    assert count==1
    page.evaluate("window.libraryDelay=0")
    page.locator("#gallery-thumb-btn").click()
    page.wait_for_function("document.querySelectorAll('.gallery-cell').length===1")
    assert page.locator("#gallery-count-badge").inner_text()=="1"
    print("Early capture, saved photo, gallery and badge confirmed.", flush=True)
    page.close()

    page = start(browser, delay_ms=500, reject=True)
    page.wait_for_function("document.querySelector('#permission-overlay').classList.contains('is-open')")
    assert "アクセスが必要" in page.locator("#permission-title").inner_text()
    page.evaluate("window.denyCamera=false")
    page.locator("#retry-camera-btn").click()
    page.wait_for_function("startup.frame !== undefined")
    print("Permission denial and retry confirmed.", flush=True)
    browser.close()
