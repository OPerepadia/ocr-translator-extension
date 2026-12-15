# Translate all images

The popup's **Translate all images** switch translates the large images on a page and draws the translation over each one. It works in one tab: it keeps going as the tab opens other pages of the same site, and goes off for good when the tab opens another site. A bar in the corner shows the progress and holds the controls for all images; its close button turns the switch off. The code is in [`page-images.ts`](../src/entrypoints/content/page-images.ts) and [`image-tabs.ts`](../src/background/image-tabs.ts).

Each page asks the background once whether its tab is on. The background does not watch tabs, so a visit to a page the extension cannot run on, such as a browser page, does not turn the switch off.

## Which images

- `<img>` and `<canvas>` elements in the top frame, shown at least 250 × 250 px.
- The picture itself must be at least 250 × 250 px too. Lazy-loading pages often stretch a tiny placeholder over the box; it is skipped, and the image is read once the real picture loads.
- Blurred images (a CSS `blur()` on the image) are skipped. Galleries often put a blurred copy behind the sharp picture.
- An image the page paints over, such as the page under a reader or lightbox, waits until it is uncovered, and is left out of the count. Cards of an image that gets covered are hidden until it is uncovered. Only images on screen can be checked; the rest count as uncovered.
- New images, and images that switch to another picture, are picked up while the session is open.
- Images in iframes and CSS backgrounds are skipped.

## Canvas pages

Some comic readers draw each page on a canvas. While the tab is visible, [page-canvases.ts](../src/entrypoints/content/page-canvases.ts) checks canvases within one screen of the view about twice a second. It skips blank pages and waits for two matching samples before reading the full-size picture.

Once a page is queued, the extension checks it for changes only while it is on screen. When it comes into view, the extension checks it right away. If the reader has drawn a new page on the same canvas, the old translation disappears and the check starts again.

Some readers put an empty canvas over the page to catch clicks. Both the image picker and automatic translation look through this layer. If the reader paints over the page, the cards hide until it clears the layer.

If the browser blocks access to a canvas, automatic translation skips it and continues reading other canvases. Clicking the blocked canvas in **Translate area or image** can still read the visible part from a screenshot in the top frame.

## Order and limits

- One image is read at a time, since the OCR worker runs one model at a time anyway.
- An image the user asked about goes first (a retry, or text corrected in a card), then the one nearest the view. Among several images on screen, the one that shows the largest part of itself goes first.
- The extension reads the images on screen and up to 20 nearby images off screen. Canvases count toward that limit only within one screen of the view. A new language or provider follows the same rule.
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

- The tab's toolbar icon shows **ON** while the page translates its images, so it is easy to see that the extension is still working once the popup is closed. The page tells the background when it starts and stops. Browsers clear the mark on every navigation, even a hash change, so [`badge.ts`](../src/background/badge.ts) asks the page again each time it finishes loading.
- The translations are hidden while a region is selected, so its screenshot does not read them.
- The image hover button is off while the bar is open.
- Starting live translation turns the switch off, since live translation reads the screen.
