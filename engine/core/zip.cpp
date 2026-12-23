// Zip archives (core/zip.hpp). Written with each file deflated by zlib in
// pieces, every piece of every file side by side on the job's threads, in
// the plain headers every reader takes: no extra field, no zip64, no data
// descriptor. Read with zlib's inflate, zip64's records too, once every
// file's place and sizes are held to the archive's bytes, each file held to
// its CRC-32.
#include "core/zip.hpp"

#include <oneapi/tbb/parallel_for.h>
#include <zlib.h>

#include <algorithm>
#include <cmath>
#include <ctime>
#include <limits>
#include <map>
#include <stdexcept>
#include <tuple>

#include "platform/platform.hpp"

namespace cadeng {

namespace {

using u8 = std::uint8_t;

/// zlib's level.
constexpr int LEVEL = 6;
/// Chunk size per thread for parallel deflate (16 KiB balances compression ratio and multi-core speedup).
constexpr std::size_t PIECE = std::size_t(1) << 14;
/// How far back deflate's matches reach: what a piece is primed with of the one before it.
constexpr std::size_t WINDOW = std::size_t(1) << 15;
/// The most deflate makes of each byte it reads: a match of 258 bytes in two bits (zlib's FAQ, 1032 to 1).
constexpr std::size_t RATIO = 1032;
/// Max combined uncompressed bytes accepted from one zip (2 GiB guards against zip bombs while permitting large 3MF models).
constexpr std::size_t MOST = std::size_t(2) << 30;
/// What a size or a place says where it is too large for its field, and is in zip64's (`unzip`).
constexpr std::size_t FULL = 0xFFFFFFFF;

/// A thread's zlib deflater, kept for its next piece: one made for each piece took 10 µs, twice a slicer config's whole deflate.
struct Deflater {
    z_stream z{};
    Deflater() {
        if (deflateInit2(&z, LEVEL, Z_DEFLATED, -15, 8, Z_DEFAULT_STRATEGY) != Z_OK) throw std::bad_alloc();
    }
    ~Deflater() { deflateEnd(&z); }
};

/// Reusable zlib raw-deflate inflater for `unzip`.
struct Inflater {
    z_stream z{};
    Inflater() {
        if (inflateInit2(&z, -15) != Z_OK) throw std::bad_alloc();
    }
    ~Inflater() { inflateEnd(&z); }
};

/// A piece of a file as raw deflate and its CRC-32, primed with the `window` bytes before it, so that its matches reach as far
/// back as one stream's would. A piece but the last ends where zlib's sync flush ends it, at a byte and in no final block, so
/// that the pieces in their order are one deflate stream (as pigz deflates).
std::pair<std::vector<u8>, uLong> piece(std::span<const u8> window, std::span<const u8> data, bool last) {
    thread_local Deflater deflater;
    z_stream& z = deflater.z;
    if (deflateReset(&z) != Z_OK) throw std::runtime_error("zlib could not start a piece");
    if (!window.empty() && deflateSetDictionary(&z, window.data(), static_cast<uInt>(window.size())) != Z_OK) throw std::runtime_error("zlib refused a piece's window");
    // deflateBound is what Z_FINISH writes at most; a sync flush's empty stored block, at most 5 bytes more, fits in the 16 past it.
    std::vector<u8> out(deflateBound(&z, data.size()) + 16);
    z.next_in = const_cast<Bytef*>(data.data());
    z.avail_in = static_cast<uInt>(data.size());
    z.next_out = out.data();
    z.avail_out = static_cast<uInt>(out.size());
    const int r = deflate(&z, last ? Z_FINISH : Z_SYNC_FLUSH);
    if (r != (last ? Z_STREAM_END : Z_OK) || z.avail_in || !z.avail_out) throw std::runtime_error("zlib did not deflate a piece whole");
    out.resize(out.size() - z.avail_out);
    return {std::move(out), crc32(0, data.data(), static_cast<uInt>(data.size()))};
}

/// `data` as raw deflate and its CRC-32, its pieces deflated side by side.
std::pair<std::vector<u8>, std::uint32_t> deflated(std::span<const u8> data) {
    const std::size_t pieces = std::max<std::size_t>(1, (data.size() + PIECE - 1) / PIECE);
    std::vector<std::pair<std::vector<u8>, uLong>> done(pieces);
    tbb::parallel_for(std::size_t(0), pieces, [&](std::size_t p) {
        const std::size_t from = p * PIECE, behind = std::min(WINDOW, from);
        done[p] = piece(data.subspan(from - behind, behind), data.subspan(from, std::min(PIECE, data.size() - from)), p + 1 == pieces);
    });
    std::size_t size = 0;
    for (const auto& d : done) size += d.first.size();
    std::vector<u8> out;
    out.reserve(size);
    uLong crc = 0;
    for (std::size_t p = 0; p < pieces; ++p) {
        out.insert(out.end(), done[p].first.begin(), done[p].first.end());
        crc = crc32_combine(crc, done[p].second, static_cast<z_off_t>(std::min(PIECE, data.size() - p * PIECE)));
    }
    return {std::move(out), static_cast<std::uint32_t>(crc)};
}

/// A time as a header dates it, its time in the low half and its date in the high: local time, to two seconds, held to the
/// years a header can say (1980 to 2107).
std::uint32_t dos_time(std::optional<double> mtime) {
    const std::time_t seconds = mtime ? static_cast<std::time_t>(std::floor(*mtime / 1000)) : std::time(nullptr);
    const std::tm t = platform::local_time(static_cast<std::int64_t>(seconds));
    if (t.tm_year < 80) return (1U << 21) | (1U << 16);
    if (t.tm_year > 207) return (127U << 25) | (12U << 21) | (31U << 16) | (23U << 11) | (59U << 5) | 29U;
    return (static_cast<std::uint32_t>(t.tm_year - 80) << 25) | (static_cast<std::uint32_t>(t.tm_mon + 1) << 21) | (static_cast<std::uint32_t>(t.tm_mday) << 16) | (static_cast<std::uint32_t>(t.tm_hour) << 11) |
           (static_cast<std::uint32_t>(t.tm_min) << 5) | (static_cast<std::uint32_t>(t.tm_sec) >> 1);
}

void put16(std::vector<u8>& out, std::size_t v) {
    out.push_back(static_cast<u8>(v));
    out.push_back(static_cast<u8>(v >> 8));
}

void put32(std::vector<u8>& out, std::size_t v) {
    put16(out, v & 0xFFFF);
    put16(out, v >> 16);
}

}  // namespace

std::vector<std::uint8_t> zip(const std::vector<ZipFile>& files, std::optional<double> mtime) {
    struct Packed {
        std::vector<u8> data;
        std::uint32_t crc = 0;
        std::size_t offset = 0;
    };
    if (files.size() > 0xFFFF) throw std::length_error("a zip of more than 65,535 files, which this writes no zip64 for");
    for (const ZipFile& f : files)
        if (f.name.size() > 0xFFFF) throw std::invalid_argument("a zip's file name of more than 65,535 bytes");
    std::vector<Packed> packed(files.size());
    tbb::parallel_for(std::size_t(0), files.size(), [&](std::size_t k) { std::tie(packed[k].data, packed[k].crc) = deflated(files[k].data); });
    std::size_t size = 22;
    for (std::size_t k = 0; k < files.size(); ++k) {
        size += 30 + 46 + 2 * files[k].name.size() + packed[k].data.size();
        if (files[k].data.size() > 0xFFFFFFFF || size > 0xFFFFFFFF) throw std::length_error("a zip of more than 4 GiB, which this writes no zip64 for");
    }
    const std::uint32_t when = dos_time(mtime);
    std::vector<u8> out;
    out.reserve(size);
    // What the local header and the directory's both say of a file: from the version it needs to its extra field's length, none.
    const auto common = [&](std::size_t k) {
        const std::string& name = files[k].name;
        put16(out, 20);
        put16(out, std::ranges::any_of(name, [](char c) { return static_cast<u8>(c) >= 0x80; }) ? 0x800 : 0);
        put16(out, 8);
        put32(out, when);
        put32(out, packed[k].crc);
        put32(out, packed[k].data.size());
        put32(out, files[k].data.size());
        put16(out, name.size());
        put16(out, 0);
    };
    for (std::size_t k = 0; k < files.size(); ++k) {
        packed[k].offset = out.size();
        put32(out, 0x04034B50);
        common(k);
        out.insert(out.end(), files[k].name.begin(), files[k].name.end());
        out.insert(out.end(), packed[k].data.begin(), packed[k].data.end());
    }
    const std::size_t directory = out.size();
    for (std::size_t k = 0; k < files.size(); ++k) {
        put32(out, 0x02014B50);
        put16(out, 20);
        common(k);
        put16(out, 0);
        put16(out, 0);
        put16(out, 0);
        put32(out, 0);
        put32(out, packed[k].offset);
        out.insert(out.end(), files[k].name.begin(), files[k].name.end());
    }
    const std::size_t listed = out.size() - directory;
    put32(out, 0x06054B50);
    put32(out, 0);
    put16(out, files.size());
    put16(out, files.size());
    put32(out, listed);
    put32(out, directory);
    put16(out, 0);
    return out;
}

std::vector<ZipFile> unzip(std::span<const std::uint8_t> d, const std::function<bool(std::string_view)>& wanted) {
    // A place is checked against the file before anything is added to it: a zip64's are 64 bits, and one near the top
    // wrapped back into the file.
    const auto b2 = [&](std::size_t at) -> std::uint32_t {
        if (at >= d.size() || d.size() - at < 2) throw std::invalid_argument("a zip that ends early");
        return d[at] | (d[at + 1] << 8);
    };
    const auto b4 = [&](std::size_t at) -> std::uint32_t { return b2(at) | (b2(at + 2) << 16); };
    if (d.size() < 22) throw std::invalid_argument("no zip: too short");
    std::size_t e = d.size() - 22;
    for (; b4(e) != 0x6054B50; --e)
        if (!e || d.size() - e > 65558) throw std::invalid_argument("no zip: no end of its directory");
    const auto b8 = [&](std::size_t at) -> std::size_t { return b4(at) + static_cast<std::size_t>(b4(at + 4)) * 4294967296ULL; };
    std::size_t count = b2(e + 8);
    if (!count) return {};
    std::size_t o = b4(e + 16);
    // Zip64, as lib3mf writes it: the directory's count and place in its own end record, which its locator, the 20 bytes
    // before the end record, places. A zip of 65,535 files with no locator has none: what was at a locator's place was
    // taken for the record's, and the zip refused as ending early.
    if ((o == FULL || count == 0xFFFF) && e >= 20 && b4(e - 20) == 0x7064B50) {
        const std::size_t ze = b8(e - 12);
        if (b4(ze) == 0x6064B50) count = b8(ze + 32), o = b8(ze + 48);
    }
    // Every file wanted, its place and sizes held to the archive's bytes, before any is inflated: one that said it held
    // 4 GB was given 4 GB before its few bytes were inflated, and a directory naming one deflated file again and again
    // inflated it each time.
    struct Entry {
        std::string name;
        std::uint32_t method, crc;
        std::size_t at, packed, size;
    };
    std::vector<Entry> kept;
    std::map<std::string, std::size_t, std::less<>> place;
    for (std::size_t k = 0; k < count; ++k) {
        if (b4(o) != 0x2014B50) throw std::invalid_argument("a zip whose directory is broken");
        const std::uint32_t flag = b2(o + 8), method = b2(o + 10), crc = b4(o + 16);
        const std::uint32_t fnl = b2(o + 28), extra = b2(o + 30), comment = b2(o + 32);
        std::size_t packed = b4(o + 20), size = b4(o + 24), local = b4(o + 42);
        if (o + 46 + fnl + extra > d.size()) throw std::invalid_argument("a zip that ends early");
        // A size or a place too large for its field is in zip64's own block of the extra field (header 1), eight bytes
        // each, of those too large alone, in this order: one that ran past its block, or a search past the extra field,
        // read the next file's name for its sizes.
        if (size == FULL || packed == FULL || local == FULL) {
            const std::size_t end = o + 46 + fnl + extra;
            std::size_t x = o + 46 + fnl;
            for (;; x += 4 + b2(x + 2)) {
                if (end - x < 4 || end - x - 4 < b2(x + 2)) throw std::invalid_argument("a zip whose directory is broken: a file's sizes are in no zip64 field");
                if (b2(x) == 1) break;
            }
            std::size_t at = x + 4;
            const std::size_t stop = at + b2(x + 2);
            for (std::size_t* field : {&size, &packed, &local}) {
                if (*field != FULL) continue;
                if (stop - at < 8) throw std::invalid_argument("a zip whose directory is broken: a file's zip64 field is cut short");
                *field = b8(at);
                at += 8;
            }
        }
        std::string name;
        const auto raw = d.subspan(o + 46, fnl);
        if (flag & 2048) {
            name.assign(raw.begin(), raw.end());
        } else {
            for (const u8 ch : raw) {
                if (ch < 0x80) name += static_cast<char>(ch);
                else name += static_cast<char>(0xC0 | (ch >> 6)), name += static_cast<char>(0x80 | (ch & 0x3F));
            }
        }
        o += 46 + fnl + extra + comment;
        if (wanted && !wanted(name)) continue;
        if (method != 0 && method != 8) throw std::invalid_argument("a zip whose file " + name + " is compressed in a way this does not read (" + std::to_string(method) + ")");
        if (local >= d.size() || d.size() - local < 30) throw std::invalid_argument("a zip that ends early");
        const std::size_t at = local + 30 + b2(local + 26) + b2(local + 28);
        if (at > d.size() || packed > d.size() - at) throw std::invalid_argument("a zip that ends early");
        if (method == 0) size = packed;
        else if (size / RATIO > packed) throw std::invalid_argument("a zip whose file " + name + " says it holds more than its bytes inflate to");
        // A name met again keeps its first place and its last bytes: those before are never inflated.
        if (const auto it = place.find(name); it != place.end()) {
            kept[it->second] = {std::move(name), method, crc, at, packed, size};
            continue;
        }
        place.emplace(name, kept.size());
        kept.push_back({std::move(name), method, crc, at, packed, size});
    }
    std::size_t total = 0;
    for (const Entry& f : kept) {
        if (f.size > MOST - total) throw std::invalid_argument("a zip whose files inflate to more than " + std::to_string(MOST >> 30) + " GiB");
        total += f.size;
    }
    std::vector<ZipFile> out;
    out.reserve(kept.size());
    Inflater inflater;
    for (Entry& f : kept) {
        std::vector<u8> data;
        if (f.method == 0) {
            data.assign(d.begin() + static_cast<std::ptrdiff_t>(f.at), d.begin() + static_cast<std::ptrdiff_t>(f.at + f.packed));
        } else {
            data.resize(f.size);
            z_stream& z = inflater.z;
            if (inflateReset(&z) != Z_OK) throw std::runtime_error("zlib could not start inflating");
            u8 dummy = 0;
            std::size_t in_left = f.packed;
            const u8* in_ptr = d.data() + f.at;
            z.next_in = &dummy;
            z.avail_in = 0;
            z.next_out = data.empty() ? &dummy : data.data();
            z.avail_out = static_cast<uInt>(data.size());
            int r = Z_OK;
            for (;;) {
                if (!z.avail_in && in_left) {
                    const uInt step = static_cast<uInt>(std::min<std::size_t>(in_left, std::numeric_limits<uInt>::max()));
                    z.next_in = const_cast<Bytef*>(in_ptr);
                    z.avail_in = step;
                    in_ptr += step;
                    in_left -= step;
                }
                r = inflate(&z, in_left ? Z_NO_FLUSH : Z_FINISH);
                if (r != Z_OK || !in_left) break;
            }
            if (r != Z_STREAM_END) throw std::invalid_argument("a zip whose file " + f.name + " does not inflate");
            data.resize(data.size() - z.avail_out);
        }
        const std::uint32_t sum = data.empty() ? 0 : static_cast<std::uint32_t>(crc32(0, data.data(), static_cast<uInt>(data.size())));
        if (sum != f.crc) throw std::invalid_argument("a zip whose file " + f.name + " is not the bytes its CRC-32 says");
        out.push_back({std::move(f.name), std::move(data)});
    }
    return out;
}

}  // namespace cadeng
