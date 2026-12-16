"""Synthetic fixtures for the PDF worker, independent of local OCR binaries."""
import csv
import io
import json
from pathlib import Path
import runpy
import unittest
from unittest.mock import patch

worker = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts" / "ajr_extract_document.py"))
read_pdf = worker["read_pdf"]
environment = read_pdf.__globals__


def tsv(*paragraphs):
    output = io.StringIO()
    writer = csv.writer(output, delimiter="\t", lineterminator="\n")
    writer.writerow("level page_num block_num par_num line_num word_num left top width height conf text".split())
    for block, paragraph in enumerate(paragraphs, 1):
        for line, sentence in enumerate(paragraph, 1):
            x = 400 if block == 3 else 10
            for index, word in enumerate(sentence.split(), 1):
                width = len(word) * 7
                writer.writerow([5, 1, block, 1, line, index, x, line * 18, width, 12,
                                 45 if word == "999" else 96, word])
                x += width + 4
    return output.getvalue()


class HybridPdf(unittest.TestCase):
    def extract(self, native, recognised, cap=24):
        calls = []

        def run(args, *_unused, **_options):
            if args[1] == "--is-encrypted":
                return 2, b""
            if args[0] == "qpdf":
                return 0, json.dumps({"qpdf": [], "pages": [{} for _ in native]}).encode()
            return 0, ("\f".join(native) + "\f").encode()

        def ocr(_directory, position, _deadline):
            calls.append(position)
            return recognised.get(position, ("", "unreadable"))

        with patch.dict(environment, {"run_tool": run, "read_page_ocr": ocr, "OCR_PAGES": cap}):
            result = read_pdf(b"%PDF-1.7\n")
        return result, calls

    def test_mixed_pages_keep_late_sections_and_unreadable_status(self):
        article = "Introduction\nThe authors introduce this synthetic journal study and explain its context."
        late = tsv(["4. Results"], ["The fitted model used a reliable positive estimate."],
                   ["5. Limitations", "The cross-sectional study cannot establish direction.",
                    "A low quality line claims 999 respondents."])
        result, calls = self.extract([article, "", "", ""], {2: (late, ""), 3: ("", "unreadable")}, cap=2)
        self.assertEqual(calls, [2, 3])
        self.assertEqual(result["pages"], 4)
        self.assertEqual([page["status"] for page in result["pageStatus"]],
                         ["readable", "partial", "unreadable", "unreadable"])
        self.assertEqual(result["pageStatus"][3]["reason"], "budget_exhausted")
        self.assertIn("Limitations", result["sections"])
        self.assertEqual(result["blocks"][-1]["page"], 2)
        self.assertTrue(all("999" not in block["text"] for block in result["blocks"]))

    def test_two_scanned_pages_are_fully_read_and_do_not_use_bibliography(self):
        scan = tsv(["Methods", "A fictional study used repeated observations."],
                   ["Results", "Patterns varied across the observed groups."])
        end = tsv(["Discussion", "The authors describe implications for further appraisal."],
                  ["References", "A cited author reported an unrelated result."])
        result, calls = self.extract(["", ""], {1: (scan, None), 2: (end, None)})
        self.assertEqual(calls, [1, 2])
        self.assertEqual([page["status"] for page in result["pageStatus"]], ["readable", "readable"])
        self.assertEqual(result["sections"], ["Methodology", "Results", "Discussion"])
        self.assertTrue(all("unrelated" not in block["text"] for block in result["blocks"]))

    def test_searchable_pages_do_not_use_ocr(self):
        result, calls = self.extract([
            "Introduction\nThese synthetic papers show useful results for evaluation across several scenarios.",
            "Conclusion\nThe authors describe their results and provide recommendations for additional studies."
        ], {})
        self.assertEqual(calls, [])
        self.assertEqual([block["page"] for block in result["blocks"]], [1, 2])


if __name__ == "__main__":
    unittest.main()
