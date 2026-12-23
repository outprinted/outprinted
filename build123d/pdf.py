"""PDF text extraction and page/region PNG rendering via pypdfium2, run inside
the engine's isolated child box (`src/commands/pdf.ts`) from `job.json`."""

import codecs
import ctypes
import json
import math
import os
import struct
import zlib
import pypdfium2 as pdfium
import pypdfium2.raw as pdfium_c

_RENDER_FLAGS = pdfium_c.FPDF_ANNOT | pdfium_c.FPDF_REVERSE_BYTE_ORDER


def _jround(v: float) -> int:
    return int(math.floor(v + 0.5))


def _page_size(page) -> tuple[float, float]:
    box = page.get_cropbox(fallback_ok=False) or page.get_mediabox(fallback_ok=False)
    if box is not None and (box[2] <= box[0] or box[3] <= box[1]):
        return 0.0, 0.0
    w, h = page.get_size()
    return float(w), float(h)


def _bounded_text(page, box: tuple[float, float, float, float], limit: int) -> tuple[str, bool]:
    left, bottom, right, top = box
    tp = page.get_textpage()
    try:
        n = pdfium_c.FPDFText_GetBoundedText(tp.raw, left, top, right, bottom, None, 0)
        if n <= 0:
            return "", False
        if limit <= 0:
            return "", True
        take = min(n, limit)
        buf = (ctypes.c_ushort * take)()
        written = pdfium_c.FPDFText_GetBoundedText(tp.raw, left, top, right, bottom, buf, take)
        text = codecs.decode(memoryview(buf)[:written], "utf-16-le", errors="ignore")
        return text.replace("\r\n", "\n").replace("\r", "\n"), n > limit
    finally:
        tp.close()


def _region_box(page, w: float, h: float, region: list[float]) -> tuple[float, float, float, float]:
    # Map normalized visual fractions through PDFium's own device-to-page transform so /Rotate and /CropBox stay exact.
    dev_scale = 10000.0 / max(w, h, 1.0)
    dw = max(1, _jround(w * dev_scale))
    dh = max(1, _jround(h * dev_scale))
    left, top, right, bottom = region
    px1, py1, px2, py2 = ctypes.c_double(), ctypes.c_double(), ctypes.c_double(), ctypes.c_double()
    pdfium_c.FPDF_DeviceToPage(page.raw, 0, 0, dw, dh, 0, _jround(left * dw), _jround(top * dh), ctypes.byref(px1), ctypes.byref(py1))
    pdfium_c.FPDF_DeviceToPage(page.raw, 0, 0, dw, dh, 0, _jround(right * dw), _jround(bottom * dh), ctypes.byref(px2), ctypes.byref(py2))
    return min(px1.value, px2.value), min(py1.value, py2.value), max(px1.value, px2.value), max(py1.value, py2.value)


def _png_chunk(tag: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)


def _write_png(path: str, buf: bytes, width: int, height: int, stride: int) -> None:
    row_bytes = width * 3
    step = row_bytes + 1
    raw = bytearray(step * height)
    src = memoryview(buf).cast("B")
    dst = memoryview(raw)
    for y in range(height):
        at = y * step
        dst[at + 1 : at + step] = src[y * stride : y * stride + row_bytes]
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    idat = zlib.compress(raw, 5)
    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n")
        f.write(_png_chunk(b"IHDR", ihdr))
        f.write(_png_chunk(b"IDAT", idat))
        f.write(_png_chunk(b"IEND", b""))


def _render_png(doc, page, full_w: int, full_h: int, x0: int, y0: int, cw: int, ch: int, path: str) -> None:
    bm = pdfium_c.FPDFBitmap_CreateEx(cw, ch, pdfium_c.FPDFBitmap_BGR, None, 0)
    if not bm:
        raise RuntimeError(f"failed to allocate {cw}x{ch} bitmap")
    try:
        pdfium_c.FPDFBitmap_FillRect(bm, 0, 0, cw, ch, 0xFFFFFFFF)
        pdfium_c.FPDF_RenderPageBitmap(bm, page.raw, -x0, -y0, full_w, full_h, 0, _RENDER_FLAGS)
        if doc.formenv is not None:
            pdfium_c.FPDF_FFLDraw(doc.formenv.raw, bm, page.raw, -x0, -y0, full_w, full_h, 0, _RENDER_FLAGS)
        stride = pdfium_c.FPDFBitmap_GetStride(bm)
        ptr = pdfium_c.FPDFBitmap_GetBuffer(bm)
        if not ptr:
            raise RuntimeError("PDFium returned a null bitmap buffer")
        buf = (ctypes.c_ubyte * (stride * ch)).from_address(ptr)
        _write_png(path, buf, cw, ch, stride)
    finally:
        pdfium_c.FPDFBitmap_Destroy(bm)


def _run(job: dict) -> dict:
    mode = job["mode"]
    page_read = int(job["pageRead"])
    max_total = int(job["maxTotal"])
    try:
        doc = pdfium.PdfDocument("in.pdf")
    except Exception as e:
        return {"error": str(e).rstrip(".")}

    try:
        total_pages = len(doc)
        if mode == "text":
            whole = True
            total_written = 0
            with open("text.txt", "w", encoding="utf-8", newline="\n") as out:
                for idx in range(total_pages):
                    remaining = max_total - total_written
                    if remaining <= 0:
                        whole = False
                        break
                    page = doc[idx]
                    try:
                        w, h = _page_size(page)
                        if w > 0 and h > 0:
                            cap = min(page_read, remaining)
                            text, cut = _bounded_text(page, page.get_bbox(), cap)
                        else:
                            text, cut = "", False
                    finally:
                        page.close()
                    if idx:
                        out.write("\f")
                    out.write(text)
                    total_written += len(text)
                    if cut and remaining <= page_read:
                        whole = False
                        break
            return {"pages": total_pages, "whole": whole}

        first = int(job["first"])
        last = int(job["last"])
        picture = int(job["picture"])
        finest = float(job["finest"])
        region = job.get("region")

        if first > total_pages:
            return {"pages": total_pages, "items": []}

        doc.init_forms()
        os.makedirs("pages", exist_ok=True)
        items = []
        total_written = 0
        with open("text.txt", "w", encoding="utf-8", newline="\n") as out:
            end_page = min(last, total_pages)
            for p_num in range(first, end_page + 1):
                page = doc[p_num - 1]
                try:
                    w, h = _page_size(page)
                    if not (w > 0 and h > 0):
                        return {"pages": total_pages, "error": f"page {p_num} has no size"}
                    if region is not None:
                        left, top, right, bottom = region
                        across = (right - left) * w
                        down = (bottom - top) * h
                        span = max(across, down)
                        if not (span > 0):
                            return {"pages": total_pages, "error": f"the region on page {p_num} is empty"}
                        scale = min(finest, picture / span)
                        full_w = max(1, _jround(w * scale))
                        full_h = max(1, _jround(h * scale))
                        x0 = _jround(left * w * scale)
                        y0 = _jround(top * h * scale)
                        cw = max(1, _jround(across * scale))
                        ch = max(1, _jround(down * scale))
                        box = _region_box(page, w, h, region)
                    else:
                        scale = picture / max(w, h)
                        full_w = max(1, _jround(w * scale))
                        full_h = max(1, _jround(h * scale))
                        x0, y0, cw, ch = 0, 0, full_w, full_h
                        box = page.get_bbox()

                    _render_png(doc, page, full_w, full_h, x0, y0, cw, ch, os.path.join("pages", f"p-{p_num}.png"))
                    remaining = max(0, max_total - total_written)
                    text, _ = _bounded_text(page, box, min(page_read, remaining))
                finally:
                    page.close()

                if p_num > first:
                    out.write("\f")
                out.write(text)
                total_written += len(text)
                items.append({"page": p_num, "width": w, "height": h, "scale": scale, "px": [cw, ch]})

        return {"pages": total_pages, "items": items}
    finally:
        doc.close()


with open("result.json", "w", encoding="utf-8") as _f:
    json.dump(_run(_CAD_PDF), _f)
