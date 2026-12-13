"""Small visual-content regression signal; rendered slides still need design review."""
import json
import posixpath
import sys
from urllib.parse import unquote, urlsplit
from xml.etree import ElementTree as ET
from zipfile import ZipFile

NS = {"p": "http://schemas.openxmlformats.org/presentationml/2006/main", "a": "http://schemas.openxmlformats.org/drawingml/2006/main"}


def inspect(filename):
    with ZipFile(filename) as package:
        presentation = ET.fromstring(package.read("ppt/presentation.xml"))
        size = presentation.find("p:sldSz", NS)
        area = int(size.get("cx")) * int(size.get("cy"))
        # A template or reordered deck can have gaps and out-of-order filenames.
        rels = ET.fromstring(package.read("ppt/_rels/presentation.xml.rels"))
        targets = {
            rel.get("Id"): posixpath.normpath(posixpath.join("ppt", unquote(urlsplit(rel.get("Target")).path))).lstrip("/")
            for rel in rels if rel.get("Type", "").endswith("/slide") and rel.get("TargetMode") != "External"
        }
        rid = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
        slide_names = [targets[slide.get(rid)] for slide in presentation.findall("p:sldIdLst/p:sldId", NS)]
        slides = []
        for name in slide_names:
            root = ET.fromstring(package.read(name))
            pictures = root.findall(".//p:pic", NS)
            meaningful_images = 0
            for picture in pictures:
                extent = picture.find("p:spPr/a:xfrm/a:ext", NS)
                if extent is not None and int(extent.get("cx")) * int(extent.get("cy")) / area >= 0.15:
                    meaningful_images += 1
            text = [element.text for element in root.findall(".//a:t", NS) if element.text]
            slides.append({"slide": len(slides) + 1, "pictures": len(pictures), "largeImages": meaningful_images, "text": text})
        return {"slides": slides, "slideCount": len(slides), "imageCount": sum(s["pictures"] for s in slides), "slidesWithLargeImages": sum(s["largeImages"] > 0 for s in slides)}


if __name__ == "__main__":
    result = inspect(sys.argv[1])
    print(json.dumps(result, ensure_ascii=False, indent=2))
    if "--check-city" in sys.argv[2:]:
        assert result["slidesWithLargeImages"] >= 2, "City presentation regression: fewer than two slides show substantial imagery"
