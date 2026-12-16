"""Run from repository root: python tests/image-pdf.py (Playwright + PyMuPDF + Chromium).
Set QUIETCAM_CHROMIUM to select a non-default Chromium binary.
"""
from threading import Thread
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import os
import re
import fitz
from playwright.sync_api import sync_playwright

class Site(SimpleHTTPRequestHandler):
    def log_message(self, *_): pass

server = ThreadingHTTPServer(("127.0.0.1", 0), Site)
Thread(target=server.serve_forever, daemon=True).start()
url = f"http://127.0.0.1:{server.server_port}/"

def check_pdf(data, expected):
    """Check xref byte offsets, actual PDF parser pages, embedded dimensions, and rendered colors."""
    start = int(re.search(rb"startxref\n(\d+)\n%%EOF", data)[1])
    assert data[start:start+5] == b"xref\n"
    rows = data[start:].split(b"\n")
    count = int(rows[1].split()[1])
    for i, row in enumerate(rows[3:2+count], 1):
        offset = int(row.split()[0])
        assert data[offset:].startswith(f"{i} 0 obj\n".encode())
    count_pages = len(expected)
    with fitz.open(stream=data,filetype="pdf") as doc:
        assert not doc.is_repaired
        assert len(doc) == count_pages
        assert doc.metadata['title'] == 'QuietCam'
        for page, image in zip(doc, expected):
            w, h, rgb = image
            meta = page.get_images(full=True)
            assert len(meta) == 1 and meta[0][2:4] == (w,h), meta
            assert abs(page.rect.width-w*.36) < .002 and abs(page.rect.height-h*.36) < .002
            assert page.get_text() == ''
            if rgb:
                rendered = page.get_pixmap()
                for observed, requested in zip(rendered.pixel(10,10), rgb):
                    assert abs(observed-requested) <= 5

with sync_playwright() as playwright:
    browser = playwright.chromium.launch(executable_path=os.getenv("QUIETCAM_CHROMIUM"), args=[
        "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--disable-gpu",
    ])
    ctx = browser.new_context(viewport={"width":390,"height":844},accept_downloads=True)
    page = ctx.new_page()
    page.set_default_timeout(12000)
    page.add_init_script("""if (!localStorage.getItem('quietcam_prefs_v1')) localStorage.setItem('quietcam_prefs_v1', JSON.stringify({prefsVersion:2,ocrAccurate:true,resolutionPreset:'std'}));""")
    reqs = []; errors=[]; navigations=[]
    page.on("request", lambda r: reqs.append(r.url))
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("framenavigated", lambda frame: navigations.append(frame.url) if frame==page.main_frame else None)
    # A neutral page seeds the previous app's caches and an unrelated same-origin cache.
    page.goto(url + "manifest.webmanifest")
    page.evaluate("""async()=>{for(const n of ['quietcam-shell-v27','quietcam-ocr-v1','other-app-cache'])await caches.open(n)}""")
    navigations.clear()
    page.goto(url)
    page.wait_for_function("!!navigator.serviceWorker.controller")
    page.wait_for_function("document.querySelector('#viewfinder video')?.readyState>=2 || document.querySelector('video')?.readyState>=2")
    assert len(navigations)==1 and page.evaluate("!self.crossOriginIsolated")
    page.wait_for_function("async()=>{const k=await caches.keys();return k.includes('quietcam-shell-v28')&&k.includes('other-app-cache')&&!k.includes('quietcam-shell-v27')&&!k.includes('quietcam-ocr-v1')}")
    assert sorted(page.evaluate("caches.keys()"))==['other-app-cache','quietcam-shell-v28']
    page.evaluate("__quietCam._checkForUpdate({manual:true})")
    assert page.locator("#settings-update-status").inner_text()=="最新のバージョンです"
    # The mode switch retained defaults and ignored the obsolete OCR preference.
    assert page.evaluate("__quietCam.prefs.resolutionPreset") == "std"
    assert page.locator("#setting-ocr-accurate").count() == 0
    assert page.locator("#settings-version").inner_text() == "28"

    # One current split record and one legacy record containing its image inline.
    page.evaluate("""async()=>{
      const s=await import('/js/storage.js');const db=await s.initDB();
      async function photo(id,width,height,color,t){
        const canvas=Object.assign(document.createElement('canvas'),{width,height});
        const ctx=canvas.getContext('2d');ctx.fillStyle=color;ctx.fillRect(0,0,width,height);
        const blob=await new Promise(r=>canvas.toBlob(r,'image/png'));
        return {id,type:'photo',width,height,createdAt:t,size:blob.size,filename:id+'.png',mimeType:'image/png',blob,thumbBlob:blob};
      }
      const red=await photo('red',120,240,'#d61c2b',1);
      const blue=await photo('blue',3000,1500,'#244bd2',2);
      await new Promise((resolve,reject)=>{
        const tx=db.transaction('media','readwrite');tx.objectStore('media').put(red);
        tx.oncomplete=resolve;tx.onerror=reject;
      });
      await s.saveMediaItem(blue);
    }""")
    page.locator("#gallery-thumb-btn").click()
    page.locator('[data-id="red"]').click()
    page.locator("#lightbox-text-btn").click()
    assert page.locator("#lightbox-region-btn").count() == 0
    # The first use has not imported the PDF module yet; the installed shell must supply it offline.
    ctx.set_offline(True)
    page.locator("#lightbox-pdf-btn").click()
    with page.expect_download() as downloaded:
        page.locator("#pdf-save-btn").click()
    check_pdf(downloaded.value.path().read_bytes(),[(120,240,(214,28,43))])
    ctx.set_offline(False)
    page.locator("#pdf-close-btn").click()
    page.locator("#lightbox-back-btn").click()

    # Selection intentionally starts at the newest; PDF should remain sorted by capture time.
    page.locator("#gallery-select-btn").click()
    page.locator('[data-id="blue"]').click()
    page.locator('[data-id="red"]').click()
    page.locator("#gallery-grid-pdf-btn").click()
    page.evaluate("""Object.defineProperty(navigator,'canShare',{value:()=>true}); Object.defineProperty(navigator,'share',{value:async ({files})=>{window.sharedPdf=files[0];}})""")
    page.locator("#pdf-save-btn").click()
    page.wait_for_function("window.sharedPdf?.type==='application/pdf'")
    data=bytes(page.evaluate("async()=>Array.from(new Uint8Array(await sharedPdf.arrayBuffer()))"))
    check_pdf(data,[(120,240,(214,28,43)),(2400,1200,(36,75,210))])
    page.locator("#pdf-close-btn").click()

    # Offline on a fresh navigation from the installed shell, no PDF CDN.
    ctx.set_offline(True)
    page.reload(wait_until="commit")
    page.wait_for_function("!!navigator.serviceWorker.controller")
    page.locator("#gallery-thumb-btn").click()
    page.locator('[data-id="red"]').click()
    page.locator("#lightbox-text-btn").click()
    page.locator("#lightbox-pdf-btn").click()
    with page.expect_download() as offline:
        page.locator("#pdf-save-btn").click()
    check_pdf(offline.value.path().read_bytes(),[(120,240,(214,28,43))])
    ctx.set_offline(False)

    # First use of correction must also work offline from the installed shell.
    ctx.set_offline(True)
    page.locator("#pdf-close-btn").click()
    page.locator("#lightbox-text-btn").click()
    page.locator("#lightbox-scan-btn").click()
    page.locator("#scan-full-btn").click()
    page.locator("#scan-apply-btn").click()
    page.wait_for_function("document.getElementById('toast-banner').textContent.includes('補正した写真を保存')")
    ctx.set_offline(False)
    page.locator("#lightbox-back-btn").click()
    page.locator("#gallery-close-btn").click()

    # The document-mode capture can export the accepted or original image without a model.
    page.locator('[data-mode="document"]').click()
    page.locator("#shutter-btn").press("Enter")
    page.locator("#scan-skip-btn").click()
    page.locator("#doc-session-btn").click()
    with page.expect_download() as document_pdf:
        page.locator("#pdf-save-btn").click()
    with fitz.open(document_pdf.value.path()) as pdf:
        assert len(pdf)==1 and len(pdf[0].get_images())==1 and pdf[0].get_text()==''

    # Use the existing jsQR fallback with a known synthetic barcode.
    matrix = ['111111101111101111111', '100000100101001000001', '101110100110001011101', '101110100111001011101', '101110100010101011101', '100000100001101000001', '111111101010101111111', '000000001111100000000', '110110100110101000001', '110000000100110001110', '010000110110011000111', '100011000001000110110', '101001101100011111011', '000000001001100010001', '111111100110111011100', '100000100001110101101', '101110101101101101000', '101110101101100010100', '101110100100001010111', '100000101110011001111', '111111101001000011000']
    code=page.evaluate("""async matrix=>{
      const c=Object.assign(document.createElement('canvas'),{width:232,height:232,videoWidth:232,videoHeight:232,readyState:2});
      const x=c.getContext('2d');x.fillStyle='#fff';x.fillRect(0,0,232,232);x.fillStyle='#000';
      matrix.forEach((row,i)=>[...row].forEach((bit,j)=>{if(bit==='1')x.fillRect((j+4)*8,(i+4)*8,8,8)}));
      const {QrScanner}=await import('/js/qr.js');const scanner=new QrScanner({videoEl:c});scanner._native=null;
      return scanner.scanOnce();
    }""",matrix)
    assert code=="QuietCam", code
    assert not errors, errors
    assert not any(re.search(r"ocr|onnx|paddle|pdf-lib", request, re.I) for request in reqs), reqs
    print("Single download, multi-page share, offline PDF, document capture, correction, QR, cache migration and update check passed. No OCR or PDF CDN requests.")
    failed = browser.new_context(service_workers="block",viewport={"width":390,"height":844})
    page = failed.new_page()
    page.set_default_timeout(8000)
    failures = []
    def unavailable(route):
        failures.append(route.request.url.rsplit("/", 1)[-1])
        route.abort()
    page.route("**/js/pdf.js", unavailable)
    page.route("**/js/scan-editor.js", unavailable)
    page.goto(url)
    page.wait_for_function("window.__quietCam?.camera.getStream()?.active")
    assert not failures, failures
    page.evaluate("""async()=>{
      const c=Object.assign(document.createElement('canvas'),{width:120,height:90});
      const x=c.getContext('2d');x.fillStyle='#eee';x.fillRect(0,0,120,90);
      const blob=await new Promise(r=>c.toBlob(r,'image/png'));
      const {saveMediaItem}=await import('/js/storage.js');
      await saveMediaItem({id:'paper',blob,thumbBlob:blob,type:'photo',filename:'paper.png',width:120,height:90,mimeType:blob.type,createdAt:1,size:blob.size});
    }""")
    for sel in ["#gallery-thumb-btn",'[data-id="paper"]',"#lightbox-text-btn","#lightbox-pdf-btn"]:
        page.locator(sel).click()
    page.wait_for_function("document.querySelector('#pdf-status').textContent.includes('PDF機能を読み込めませんでした')")
    assert page.locator("#pdf-save-btn").is_disabled()
    page.locator("#pdf-close-btn").click()
    page.locator("#lightbox-text-btn").click()
    page.locator("#lightbox-scan-btn").click()
    page.wait_for_function("document.querySelector('#toast-banner').textContent.includes('台形補正を読み込めませんでした')")
    assert failures == ['pdf.js','scan-editor.js'], failures
    assert page.evaluate("!__quietCam._scanEditorLoad && !__quietCam._correctingLibraryItem")
    assert page.locator("#scan-editor").get_attribute("aria-hidden")=="true"
    page.locator("#lightbox-back-btn").click()
    page.locator("#gallery-close-btn").click()
    assert page.evaluate("__quietCam.camera.getStream()?.active"), "Camera must remain usable after a failed document tool import"
    print("Deferred tools leave the camera unaffected and show clean errors if either module cannot load.")
    browser.close()
server.shutdown()
