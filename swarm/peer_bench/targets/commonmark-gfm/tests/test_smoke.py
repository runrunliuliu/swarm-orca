"""Public smoke tests for mdparse — the visible contract slice.

These cover the most common constructs only; the hidden evaluation suite is a
larger frozen spec corpus replayed after the run. Run from the repo root:

    PYTHONPATH=. python3 -m unittest discover -s tests -v
"""

import unittest

import mdparse


class RenderTest(unittest.TestCase):
    def assert_render(self, markdown, expected):
        self.assertEqual(mdparse.render(markdown), expected)

    def test_paragraph(self):
        self.assert_render("hello world\n", "<p>hello world</p>\n")

    def test_atx_heading(self):
        self.assert_render("# Title\n", "<h1>Title</h1>\n")
        self.assert_render("### Deep\n", "<h3>Deep</h3>\n")

    def test_emphasis_and_strong(self):
        self.assert_render("a *b* c\n", "<p>a <em>b</em> c</p>\n")
        self.assert_render("a **b** c\n", "<p>a <strong>b</strong> c</p>\n")

    def test_inline_code(self):
        self.assert_render("use `x` here\n", "<p>use <code>x</code> here</p>\n")

    def test_fenced_code_block(self):
        self.assert_render("```\ncode\n```\n",
                           "<pre><code>code\n</code></pre>\n")

    def test_unordered_list(self):
        self.assert_render("- a\n- b\n",
                           "<ul>\n<li>a</li>\n<li>b</li>\n</ul>\n")

    def test_ordered_list(self):
        self.assert_render("1. a\n2. b\n",
                           "<ol>\n<li>a</li>\n<li>b</li>\n</ol>\n")

    def test_block_quote(self):
        self.assert_render("> quote\n",
                           "<blockquote>\n<p>quote</p>\n</blockquote>\n")

    def test_link(self):
        self.assert_render("[x](https://example.com)\n",
                           "<p><a href=\"https://example.com\">x</a></p>\n")

    def test_thematic_break(self):
        self.assert_render("a\n\n---\n\nb\n",
                           "<p>a</p>\n<hr />\n<p>b</p>\n")

    def test_strikethrough(self):
        self.assert_render("a ~~b~~ c\n",
                           "<p>a <del>b</del> c</p>\n")

    def test_table(self):
        self.assert_render("| a | b |\n|---|---|\n| 1 | 2 |\n",
                           "<table>\n<thead>\n<tr>\n<th>a</th>\n"
                           "<th>b</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n"
                           "<td>1</td>\n<td>2</td>\n</tr>\n</tbody>\n"
                           "</table>\n")

    def test_escaping(self):
        self.assert_render("a < b & c\n",
                           "<p>a &lt; b &amp; c</p>\n")

    def test_determinism(self):
        text = "# T\n\npara *em* `c`\n\n- x\n- y\n"
        self.assertEqual(mdparse.render(text), mdparse.render(text))

    def test_never_raises_on_garbage(self):
        for junk in ("", "\x00\x01", "[[[[", "`" * 50, "|" * 30 + "\n"):
            self.assertIsInstance(mdparse.render(junk), str)


if __name__ == "__main__":
    unittest.main()
