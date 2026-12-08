# Translate all images

The popup's **Translate all images** button translates the large images on a page and draws the translation over each one. A bar in the corner shows the progress and holds the controls for all images. The code is in [`page-images.ts`](../src/entrypoints/content/page-images.ts).

## Which images

- `<img>` elements in the top frame, shown at least 250 × 250 px. Smaller ones are icons and thumbnails.
- The picture itself must be at least 250 × 250 px too. Lazy-loading pages often stretch a tiny placeholder over the box; it is skipped, and the image is read once the real picture loads.
- New images, and images that switch to another picture, are picked up while the session is open.
- Images in iframes, `<canvas>` and CSS backgrounds are not read.

## Order and limits

- One image is read at a time, since the OCR worker runs one model at a time anyway.
- An image the user asked about goes first (a retry, or text corrected in a card), then the one nearest the view.
- Only the images on screen and the 20 nearest ones off screen are read. The rest wait for a scroll, so a long page does not use requests for images nobody looks at. A new language or provider follows the same rule.
- Cards are drawn only for images within one screen of the view, to keep scrolling smooth.
- When the page shows only part of an image (`object-fit: cover`, or a box that hides its overflow, such as a row that scrolls sideways), the whole image is read, but its cards are clipped to the part on show. The single-image overlay does the same.

## Requests and settings

- Each image has its own request. It saves nothing and keeps no capture, so it does not replace the last single-image result.
- Images are read with the OCR model from the settings. If that model cannot read an image's script, the image's error chip offers the packaged default model, for that image only.
- The response includes a small copy of the image, which the cards take their colors from.
- The source language, target language and provider picked in the bar are saved as the defaults. A new source language reads the images again; a new target language or provider only translates their text again.

## The bar

- It starts in the bottom-right corner, away from page headers, the browser's link preview in the bottom-left, and the centered column that comic readers use.
- It can be dragged. Its place is saved for all sites as the nearest corner and the distance from it, so it stays by that corner in any window size.
- It shows a short count, such as 21/23. The full sentence is its tooltip and is what screen readers read.
- Images have no controls of their own. An image being read shows only a small spinner, so it does not distract from the page. Clicking a card opens its popover, which can copy, read aloud or correct that text.

## Other features

- The translations are hidden while a region is selected, so its screenshot does not read them.
- Live translation closes the session, since it reads the screen.
- The image hover button is off while the session is open.
- Navigating to another page closes the session.
