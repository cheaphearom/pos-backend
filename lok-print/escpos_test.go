// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.

package main

import (
	"bytes"
	"encoding/base64"
	"image"
	"image/color"
	"image/png"
	"testing"
	"time"
)

func pngB64(w, h int, draw func(img *image.NRGBA)) string {
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.Set(x, y, color.White)
		}
	}
	draw(img)
	var b bytes.Buffer
	_ = png.Encode(&b, img)
	return base64.StdEncoding.EncodeToString(b.Bytes())
}

func TestRasterPacksBitsMSBFirst(t *testing.T) {
	rows := [][]bool{{true, false, false, false, false, false, false, true, true}}
	got := raster(rows)
	want := []byte{0x1D, 0x76, 0x30, 0x00, 2, 0, 1, 0, 0x81, 0x80}
	if !bytes.Equal(got, want) {
		t.Fatalf("raster = % X, want % X", got, want)
	}
}

func TestRasterSplitsTallPicturesInBands(t *testing.T) {
	rows := make([][]bool, 600)
	for i := range rows {
		rows[i] = make([]bool, 8)
	}
	got := raster(rows)
	if n := bytes.Count(got, []byte{0x1D, 0x76, 0x30, 0x00}); n != 3 {
		t.Fatalf("bands = %d, want 3 (255+255+90)", n)
	}
	if len(got) != 3*8+600 {
		t.Fatalf("length = %d", len(got))
	}
}

func TestToBitsShrinksWideAndCentresNarrow(t *testing.T) {
	wide := pngB64(1152, 20, func(img *image.NRGBA) {
		for x := 0; x < 576; x++ { // left half black
			for y := 0; y < 20; y++ {
				img.Set(x, y, color.Black)
			}
		}
	})
	img, err := decodePNG(wide)
	if err != nil {
		t.Fatal(err)
	}
	rows := toBits(img, 576)
	if len(rows) != 10 || len(rows[0]) != 576 {
		t.Fatalf("size %dx%d, want 576x10", len(rows[0]), len(rows))
	}
	if !rows[5][100] || rows[5][400] {
		t.Fatal("left half should be black, right half white")
	}
	narrow := pngB64(100, 4, func(img *image.NRGBA) {
		for y := 0; y < 4; y++ {
			img.Set(0, y, color.Black)
		}
	})
	img, _ = decodePNG(narrow)
	rows = toBits(img, 384)
	if len(rows[0]) != 384 || !rows[0][142] || rows[0][0] {
		t.Fatal("a narrow picture is centred: its first column lands at dot 142")
	}
}

func TestTransparentIsWhite(t *testing.T) {
	img := image.NewNRGBA(image.Rect(0, 0, 8, 1)) // all transparent
	img.Set(3, 0, color.NRGBA{0, 0, 0, 255})
	rows := toBits(img, 8)
	for x, b := range rows[0] {
		if b != (x == 3) {
			t.Fatalf("dot %d = %v", x, b)
		}
	}
}

func TestSlipCopiesCutsAndDrawer(t *testing.T) {
	pic := pngB64(576, 30, func(img *image.NRGBA) { img.Set(10, 10, color.Black) })
	pr := Printer{Name: "Front", Host: "127.0.0.1", Port: 9100, PaperWidth: 80}
	data, err := slipBytes(Job{Kind: "RECEIPT", Copies: 2, OpenDrawer: true, Image: &pic}, pr, Store{Code: "PP01"}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.HasPrefix(data, cmdInit) {
		t.Fatal("starts with ESC @")
	}
	if bytes.Count(data, cmdCut) != 2 || bytes.Count(data, []byte{0x1D, 0x76, 0x30, 0x00, 72, 0}) != 2 {
		t.Fatal("two copies: two pictures 72 bytes (576 dots) wide, two cuts")
	}
	if bytes.Count(data, cmdDrawer) != 1 {
		t.Fatal("drawer opens once")
	}
	data, _ = slipBytes(Job{Kind: "RECEIPT", Copies: 9, Image: &pic}, pr, Store{}, time.Now())
	if bytes.Count(data, cmdCut) != 3 || bytes.Contains(data, cmdDrawer) {
		t.Fatal("copies capped at 3; no drawer unless asked")
	}
}

func TestTestPageFitsPaper(t *testing.T) {
	pr := Printer{Name: "Bar printer with a very long name indeed", Host: "192.168.1.52", Port: 9100, PaperWidth: 58}
	data, err := slipBytes(Job{Kind: "TEST"}, pr, Store{Code: "PP01", Name: "Phnom Penh - Central ភ្នំពេញ"}, time.Date(2026, 12, 14, 9, 30, 0, 0, time.UTC))
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range bytes.Split(data, []byte("\n")) {
		clean := bytes.TrimLeft(line, "\x1b\x1da\x01\x00!\x11@")
		if len(clean) > 32 && !bytes.Contains(line, []byte{0x1D, 0x56}) {
			t.Fatalf("line wider than 58 mm paper: %q", clean)
		}
	}
	if !bytes.Contains(data, []byte("192.168.1.52:9100")) || !bytes.Contains(data, []byte("2026-12-14 09:30:00")) {
		t.Fatal("test page shows the address and time")
	}
	if bytes.ContainsRune(data, 'ភ') {
		t.Fatal("non-ASCII is replaced on the text test page")
	}
}

func TestBadPicture(t *testing.T) {
	bad := base64.StdEncoding.EncodeToString([]byte("not a png"))
	if _, err := slipBytes(Job{Image: &bad}, Printer{PaperWidth: 80}, Store{}, time.Now()); err == nil {
		t.Fatal("a broken picture is an error, not a blank slip")
	}
}
