// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.

package main

// ESC/POS: the commands Epson, Xprinter, Rongta, Star (ESC/POS mode) and most network receipt printers understand.
// Slips arrive as pictures (so Khmer and logos print the same everywhere) and are sent as raster images.

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"image"
	_ "image/png"
	"strings"
	"time"
)

var (
	cmdInit   = []byte{0x1B, 0x40}             // ESC @  reset
	cmdCut    = []byte{0x1D, 0x56, 0x42, 0x00} // GS V B 0  feed to the cutter, then cut
	cmdDrawer = []byte{0x1B, 0x70, 0x00, 0x19, 0xFA} // ESC p 0 25 250  pulse the cash drawer (pin 2)
)

// dotsWide is the printable width in dots at 203 dpi: 576 for 80 mm paper, 384 for 58 mm.
func dotsWide(paperMM int) int {
	if paperMM == 58 {
		return 384
	}
	return 576
}

// decodePNG reads a base64 PNG.
func decodePNG(b64 string) (image.Image, error) {
	raw, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		return nil, fmt.Errorf("bad picture: %w", err)
	}
	img, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, fmt.Errorf("bad picture: %w", err)
	}
	return img, nil
}

// toBits turns a picture into rows of black (1) / white (0) dots, width `w` dots: shrunk (box average) when wider,
// centred when narrower. Transparent parts are white.
func toBits(img image.Image, w int) (rows [][]bool) {
	b := img.Bounds()
	sw, sh := b.Dx(), b.Dy()
	if sw == 0 || sh == 0 {
		return nil
	}
	scale := 1.0
	if sw > w {
		scale = float64(w) / float64(sw)
	}
	tw := int(float64(sw)*scale + 0.5)
	th := int(float64(sh)*scale + 0.5)
	if tw < 1 {
		tw = 1
	}
	if th < 1 {
		th = 1
	}
	off := (w - tw) / 2
	gray := func(x, y int) float64 {
		r, g, bl, a := img.At(b.Min.X+x, b.Min.Y+y).RGBA()
		if a == 0 {
			return 255
		}
		// luminance 0 (black) to 255 (white); r, g, b are pre-multiplied by alpha, so add the white showing through
		af := float64(a) / 0xffff
		l := (0.299*float64(r) + 0.587*float64(g) + 0.114*float64(bl)) / 257
		return l + 255*(1-af)
	}
	rows = make([][]bool, th)
	for y := 0; y < th; y++ {
		row := make([]bool, w)
		y0 := int(float64(y) / scale)
		y1 := int(float64(y+1) / scale)
		if y1 <= y0 {
			y1 = y0 + 1
		}
		if y1 > sh {
			y1 = sh
		}
		for x := 0; x < tw; x++ {
			x0 := int(float64(x) / scale)
			x1 := int(float64(x+1) / scale)
			if x1 <= x0 {
				x1 = x0 + 1
			}
			if x1 > sw {
				x1 = sw
			}
			sum, n := 0.0, 0
			for yy := y0; yy < y1; yy++ {
				for xx := x0; xx < x1; xx++ {
					sum += gray(xx, yy)
					n++
				}
			}
			row[off+x] = sum/float64(n) < 150
		}
		rows[y] = row
	}
	return rows
}

// raster encodes rows as GS v 0 commands, in bands of at most 255 rows (older printers limit the height).
func raster(rows [][]bool) []byte {
	if len(rows) == 0 {
		return nil
	}
	width := len(rows[0])
	bpr := (width + 7) / 8
	var out bytes.Buffer
	for start := 0; start < len(rows); start += 255 {
		end := start + 255
		if end > len(rows) {
			end = len(rows)
		}
		h := end - start
		out.Write([]byte{0x1D, 0x76, 0x30, 0x00, byte(bpr), byte(bpr >> 8), byte(h), byte(h >> 8)})
		for _, row := range rows[start:end] {
			line := make([]byte, bpr)
			for x, black := range row {
				if black {
					line[x/8] |= 0x80 >> uint(x%8)
				}
			}
			out.Write(line)
		}
	}
	return out.Bytes()
}

// slipBytes builds what goes to the printer for one job: the picture (or test page) for each copy, each cut, and
// the drawer pulse once at the start when asked.
func slipBytes(job Job, pr Printer, store Store, now time.Time) ([]byte, error) {
	var body []byte
	if job.Image != nil && *job.Image != "" {
		img, err := decodePNG(*job.Image)
		if err != nil {
			return nil, err
		}
		body = raster(toBits(img, dotsWide(pr.PaperWidth)))
	} else {
		body = testPage(pr, store, now)
	}
	copies := job.Copies
	if copies < 1 {
		copies = 1
	}
	if copies > 3 {
		copies = 3
	}
	var out bytes.Buffer
	out.Write(cmdInit)
	if job.OpenDrawer {
		out.Write(cmdDrawer)
	}
	for i := 0; i < copies; i++ {
		out.Write(body)
		out.Write([]byte{0x1B, 0x64, 0x03}) // ESC d 3: feed 3 lines
		out.Write(cmdCut)
	}
	return out.Bytes(), nil
}

// testPage is plain text (ASCII): no picture needed, so it proves the printer, the IP and the paper width.
func testPage(pr Printer, store Store, now time.Time) []byte {
	cols := 48
	if pr.PaperWidth == 58 {
		cols = 32
	}
	line := strings.Repeat("-", cols)
	var b bytes.Buffer
	b.Write([]byte{0x1B, 0x61, 0x01})       // centre
	b.Write([]byte{0x1D, 0x21, 0x11})       // double width and height
	b.WriteString("LOK Print\n")
	b.Write([]byte{0x1D, 0x21, 0x00})       // normal size
	b.WriteString("Test print\n" + line + "\n")
	b.Write([]byte{0x1B, 0x61, 0x00})       // left
	kv := func(k, v string) { b.WriteString(ascii(fmt.Sprintf("%-9s %s", k, v), cols) + "\n") }
	kv("Store:", store.Code+" "+store.Name)
	kv("Printer:", pr.Name)
	kv("Address:", fmt.Sprintf("%s:%d", pr.Host, pr.Port))
	kv("Paper:", fmt.Sprintf("%d mm (%d dots)", pr.PaperWidth, dotsWide(pr.PaperWidth)))
	kv("Time:", now.Format("2006-01-02 15:04:05"))
	b.WriteString(line + "\n")
	ruler := strings.Repeat("1234567890", cols/10+1)[:cols]
	b.WriteString(ruler + "\n")
	b.Write([]byte{0x1B, 0x61, 0x01})
	b.WriteString("If you can read this,\nthe printer works.\n")
	return b.Bytes()
}

// ascii keeps printable ASCII (the test page has no picture, so no Khmer) and cuts to the paper width.
func ascii(s string, max int) string {
	var b strings.Builder
	for _, r := range s {
		if r >= 32 && r < 127 {
			b.WriteRune(r)
		} else {
			b.WriteRune('?')
		}
	}
	out := b.String()
	if len(out) > max {
		out = out[:max]
	}
	return out
}
