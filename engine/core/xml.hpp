// Namespace-free SAX-style XML parser (core/xml.cpp) used for 3MF models and
// slicer metadata files.
#pragma once

#include <functional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace cadeng {

/// An element's attributes in their order, their references read and their whitespace made spaces.
using XmlAttributes = std::vector<std::pair<std::string, std::string>>;

/// The value of the attribute named `key`, the first so named; none where there is none.
const std::string* attribute(const XmlAttributes& a, std::string_view key);

/// An XML document's elements opened and closed, each by its name and attributes, and the text in them (`text`, where it is given: each run of it between two tags, its references read, its line ends one); what is not well-formed throws, after what it said before.
void parse_xml(std::string_view x, const std::function<void(std::string_view, const XmlAttributes&)>& open, const std::function<void(std::string_view)>& close, const std::function<void(std::string_view)>& text = {});

}  // namespace cadeng
