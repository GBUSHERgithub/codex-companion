# Third-party notices

This personal utility uses Electron (MIT, with Chromium/Node.js notices included in the packaged runtime) and ssh2 (MIT, copyright Brian White). Dependency license texts are retained in the bundled dependency packages. Electron runtime notices are distributed alongside the executable.

The edge panel ports the geometry and visual design of the personal Codex Side Panel. The Codex/OpenAI glyph for the panel, application, and tray icons comes from that project. No Apple font, macOS binary, or OpenAI authentication data is bundled.

Codex and OpenAI are trademarks of their respective owners. This utility is not an official OpenAI application.

## Codenotch side-notch shape

The `notchPath` shape in `src/widget.js` is ported from the Mac
`CodexEdgeNotchShape`, itself adapted from `SideNotchShape.swift` in
[Codenotch](https://github.com/vinzdg/codenotch).

MIT License

Copyright (c) 2026 Vinz

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

Cisco and AnyConnect are trademarks of Cisco. This utility controls the separately installed official Cisco CLI; no Cisco client binary is bundled. The TOTP implementation uses Node.js crypto and follows RFC 6238.
