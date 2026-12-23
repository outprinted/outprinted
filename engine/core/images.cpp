// Pictures as files hold them, read and written (core/images.hpp): PNGs read
// with libpng and written with zlib, JPEGs read and written with
// libjpeg-turbo, each one's errors a jump back to where it started.
#include "core/images.hpp"

#include <jpeglib.h>
#include <jerror.h>
#include <png.h>
#include <zlib.h>

#include <algorithm>
#include <csetjmp>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <stdexcept>

namespace cadeng {

namespace {

/// The most a decoded picture may take, bytes: what jpeg-js was allowed (1024 MB).
constexpr std::size_t MOST = std::size_t(1024) << 20;

// libpng, its errors as a jump back to where the decoding started.
struct Png {
    std::span<const std::uint8_t> bytes;
    std::size_t at = 0;
    std::string error;
    png_structp png = nullptr;
    png_infop info = nullptr;
    Pixels pixels;
    std::vector<png_bytep> rows;
};

void png_read(png_structp p, png_bytep into, std::size_t n) {
    auto* s = static_cast<Png*>(png_get_io_ptr(p));
    if (n > s->bytes.size() - s->at) png_error(p, "the file ends before the picture does");
    std::memcpy(into, s->bytes.data() + s->at, n);
    s->at += n;
}

void png_failed(png_structp p, png_const_charp message) {
    static_cast<Png*>(png_get_error_ptr(p))->error = message;
    png_longjmp(p, 1);
}

void png_warned(png_structp, png_const_charp) {}

bool png_decode(Png* s) {
    s->png = png_create_read_struct(PNG_LIBPNG_VER_STRING, s, png_failed, png_warned);
    if (!s->png) return false;
    s->info = png_create_info_struct(s->png);
    if (!s->info) return false;
    if (setjmp(png_jmpbuf(s->png))) return false;
    png_set_read_fn(s->png, s, png_read);
    png_read_info(s->png, s->info);
    const png_uint_32 width = png_get_image_width(s->png, s->info);
    const png_uint_32 height = png_get_image_height(s->png, s->info);
    const int depth = png_get_bit_depth(s->png, s->info);
    const int type = png_get_color_type(s->png, s->info);
    const bool palette = type == PNG_COLOR_TYPE_PALETTE;
    const bool gray = !(type & PNG_COLOR_MASK_COLOR);
    s->pixels.alpha = (type & PNG_COLOR_MASK_ALPHA) || (palette && png_get_valid(s->png, s->info, PNG_INFO_tRNS));
    if (static_cast<std::size_t>(width) * height * 4 > MOST) {
        s->error = "it is too large to picture";
        return false;
    }
    if (palette) png_set_palette_to_rgb(s->png);
    if (palette && png_get_valid(s->png, s->info, PNG_INFO_tRNS)) png_set_tRNS_to_alpha(s->png);
    if (gray && depth < 8) png_set_expand_gray_1_2_4_to_8(s->png);
    if (depth == 16) png_set_strip_16(s->png);
    if (gray) png_set_gray_to_rgb(s->png);
    if (!s->pixels.alpha) png_set_filler(s->png, 0xff, PNG_FILLER_AFTER);
    png_set_interlace_handling(s->png);
    png_read_update_info(s->png, s->info);
    s->pixels.width = width;
    s->pixels.height = height;
    s->pixels.rgba.resize(static_cast<std::size_t>(width) * height * 4);
    s->rows.resize(height);
    for (png_uint_32 y = 0; y < height; ++y) s->rows[y] = s->pixels.rgba.data() + static_cast<std::size_t>(y) * width * 4;
    png_read_image(s->png, s->rows.data());
    png_read_end(s->png, nullptr);
    return true;
}

/// A PNG chunk: its length, its type and data, and their CRC.
void chunk(std::vector<std::uint8_t>& out, const char* type, const std::uint8_t* data, std::size_t size) {
    const auto be = [&](std::uint32_t v) {
        for (int s = 24; s >= 0; s -= 8) out.push_back(static_cast<std::uint8_t>(v >> s));
    };
    be(static_cast<std::uint32_t>(size));
    const std::size_t at = out.size();
    out.insert(out.end(), type, type + 4);
    out.insert(out.end(), data, data + size);
    be(static_cast<std::uint32_t>(crc32(0, out.data() + at, static_cast<uInt>(size + 4))));
}

/// How hard zlib compresses a PNG's rows.
constexpr int LEVEL = 6;

// libjpeg-turbo, its errors as a jump back the same way.
struct Jpeg {
    jpeg_error_mgr err{};
    std::jmp_buf back{};
    std::string error;
};

void jpeg_failed(j_common_ptr c) {
    auto* j = reinterpret_cast<Jpeg*>(c->err);
    char words[JMSG_LENGTH_MAX];
    (*c->err->format_message)(c, words);
    j->error = words;
    std::longjmp(j->back, 1);
}

/// The most scans a JPEG is read through, as TurboJPEG advises for one of another's making (TJPARAM_SCANLIMIT): an
/// encoder's progression is some ten scans, and libjpeg's own tools write no more than 100. A progression that never
/// repeats can be some hundreds, each a pass over every block of the picture.
constexpr int MOST_SCANS = 500;

// A progression whose scan refines what the scans before it left nothing to refine (a refinement sent again, a band of
// the AC before the DC) is refused, where libjpeg-turbo only warns of it: no encoder writes one, and each scan of it is a
// pass over every block of the picture, so a JPEG of 2 MB, one refinement of 99 bytes 20,000 times, was read for
// minutes, a pool job's thread reading on past its time. A scan sent again whole passes, as many as MOST_SCANS.
void jpeg_said(j_common_ptr c, int level) {
    if (level < 0 && c->err->msg_code == JWRN_BOGUS_PROGRESSION) (*c->err->error_exit)(c);
}

void jpeg_progressed(j_common_ptr c) {
    if (reinterpret_cast<j_decompress_ptr>(c)->input_scan_number <= MOST_SCANS) return;
    auto* j = reinterpret_cast<Jpeg*>(c->err);
    j->error = "it has more than " + std::to_string(MOST_SCANS) + " scans";
    std::longjmp(j->back, 1);
}

struct JpegRead {
    Jpeg j;
    jpeg_decompress_struct d{};
    jpeg_progress_mgr progress{};
    Pixels pixels;
};

bool jpeg_decode(JpegRead* s, std::span<const std::uint8_t> bytes, std::size_t longest) {
    s->d.err = jpeg_std_error(&s->j.err);
    s->j.err.error_exit = jpeg_failed;
    s->j.err.emit_message = jpeg_said;
    if (setjmp(s->j.back)) return false;
    jpeg_create_decompress(&s->d);
    s->progress.progress_monitor = jpeg_progressed;
    s->d.progress = &s->progress;
    jpeg_mem_src(&s->d, bytes.data(), static_cast<unsigned long>(bytes.size()));
    jpeg_read_header(&s->d, TRUE);
    const bool cmyk = s->d.jpeg_color_space == JCS_CMYK || s->d.jpeg_color_space == JCS_YCCK;
    s->d.out_color_space = cmyk ? JCS_CMYK : JCS_EXT_RGBA;
    // Subsampled color spread over its pixels as jpeg-js spread it: each sample repeated, not blended.
    s->d.do_fancy_upsampling = FALSE;
    if (static_cast<std::size_t>(s->d.image_width) * s->d.image_height * 4 > MOST) {
        s->j.error = "it is too large to picture";
        return false;
    }
    if (longest) {
        const std::size_t side = std::max(s->d.image_width, s->d.image_height);
        unsigned eighths = 8;
        while (eighths > 1 && side * eighths > longest * 8) --eighths;
        s->d.scale_num = eighths;
        s->d.scale_denom = 8;
    }
    jpeg_start_decompress(&s->d);
    const std::size_t width = s->d.output_width, height = s->d.output_height;
    s->pixels.width = width;
    s->pixels.height = height;
    s->pixels.rgba.resize(width * height * 4);
    while (s->d.output_scanline < s->d.output_height) {
        JSAMPROW row = s->pixels.rgba.data() + static_cast<std::size_t>(s->d.output_scanline) * width * 4;
        jpeg_read_scanlines(&s->d, &row, 1);
    }
    jpeg_finish_decompress(&s->d);
    // CMYK as Adobe writes it, each ink inverted: each color its ink by the black's.
    if (cmyk)
        for (std::size_t i = 0; i < width * height * 4; i += 4) {
            const unsigned k = s->pixels.rgba[i + 3];
            for (int c = 0; c < 3; ++c) s->pixels.rgba[i + c] = static_cast<std::uint8_t>((s->pixels.rgba[i + c] * k + 127) / 255);
            s->pixels.rgba[i + 3] = 255;
        }
    return true;
}

struct JpegWrite {
    Jpeg j;
    jpeg_compress_struct c{};
    unsigned char* out = nullptr;
    unsigned long size = 0;
};

bool jpeg_encode(JpegWrite* s, const std::uint8_t* rgba, std::size_t width, std::size_t height, int quality) {
    s->c.err = jpeg_std_error(&s->j.err);
    s->j.err.error_exit = jpeg_failed;
    s->j.err.emit_message = jpeg_said;
    if (setjmp(s->j.back)) return false;
    jpeg_create_compress(&s->c);
    jpeg_mem_dest(&s->c, &s->out, &s->size);
    s->c.image_width = static_cast<JDIMENSION>(width);
    s->c.image_height = static_cast<JDIMENSION>(height);
    s->c.input_components = 4;
    s->c.in_color_space = JCS_EXT_RGBA;
    jpeg_set_defaults(&s->c);
    jpeg_set_quality(&s->c, quality, TRUE);
    for (int i = 0; i < s->c.num_components; ++i) s->c.comp_info[i].h_samp_factor = s->c.comp_info[i].v_samp_factor = 1;
    jpeg_start_compress(&s->c, TRUE);
    while (s->c.next_scanline < s->c.image_height) {
        JSAMPROW row = const_cast<JSAMPROW>(rgba + static_cast<std::size_t>(s->c.next_scanline) * width * 4);
        jpeg_write_scanlines(&s->c, &row, 1);
    }
    jpeg_finish_compress(&s->c);
    return true;
}

}  // namespace

bool read_png(std::span<const std::uint8_t> bytes, Pixels& out, std::string& why) {
    auto s = std::make_unique<Png>();
    s->bytes = bytes;
    const bool ok = png_decode(s.get());
    png_destroy_read_struct(&s->png, &s->info, nullptr);
    if (!ok) {
        why = s->error.empty() ? "libpng could not start" : s->error;
        return false;
    }
    out = std::move(s->pixels);
    return true;
}

bool read_jpeg(std::span<const std::uint8_t> bytes, Pixels& out, std::string& why, std::size_t longest) {
    auto s = std::make_unique<JpegRead>();
    const bool ok = jpeg_decode(s.get(), bytes, longest);
    jpeg_destroy_decompress(&s->d);
    if (!ok) {
        why = s->j.error;
        return false;
    }
    out = std::move(s->pixels);
    return true;
}

std::vector<std::uint8_t> write_png(const std::uint8_t* pixels, std::size_t width, std::size_t height, int channels) {
    const std::size_t row = width * static_cast<std::size_t>(channels);
    std::vector<std::uint8_t> raw((row + 1) * height);
    for (std::size_t y = 0; y < height; ++y) {
        raw[y * (row + 1)] = 0;
        std::memcpy(raw.data() + y * (row + 1) + 1, pixels + y * row, row);
    }
    uLongf idat_len = compressBound(static_cast<uLong>(raw.size()));
    std::vector<std::uint8_t> idat(idat_len);
    if (compress2(idat.data(), &idat_len, raw.data(), static_cast<uLong>(raw.size()), LEVEL) != Z_OK) throw std::runtime_error("zlib could not compress PNG");
    idat.resize(idat_len);
    std::vector<std::uint8_t> out{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a};
    std::uint8_t ihdr[13] = {};
    for (int i = 0; i < 4; ++i) {
        ihdr[i] = static_cast<std::uint8_t>(width >> (24 - 8 * i));
        ihdr[4 + i] = static_cast<std::uint8_t>(height >> (24 - 8 * i));
    }
    ihdr[8] = 8;
    ihdr[9] = channels == 4 ? 6 : 2;
    chunk(out, "IHDR", ihdr, sizeof ihdr);
    chunk(out, "IDAT", idat.data(), idat.size());
    chunk(out, "IEND", nullptr, 0);
    return out;
}

std::vector<std::uint8_t> write_jpeg(const std::uint8_t* rgba, std::size_t width, std::size_t height, int quality) {
    auto s = std::make_unique<JpegWrite>();
    const bool ok = jpeg_encode(s.get(), rgba, width, height, quality);
    std::vector<std::uint8_t> out;
    if (ok) out.assign(s->out, s->out + s->size);
    jpeg_destroy_compress(&s->c);
    std::free(s->out);
    if (!ok) throw std::runtime_error("the picture could not be written as a JPEG: " + s->j.error);
    return out;
}


}  // namespace cadeng
