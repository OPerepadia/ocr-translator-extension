// The URL to send the background for an image. It cannot fetch a blob URL
// owned by this frame, nor a file URL in Firefox, so those are read here. Chrome's
// content scripts can't fetch file URLs, but its background can, so those go
// through as they are.
export async function imageRequestUrl(url: string): Promise<string> {
  if (!/^(blob|file):/.test(url)) {
    return url;
  }
  return readAsDataUrl(url).catch((error: unknown) => {
    if (url.startsWith("file:")) {
      return url;
    }
    throw error;
  });
}

async function readAsDataUrl(url: string): Promise<string> {
  const blob = await (await fetch(url)).blob();
  return new Promise<string>((resolve, reject) => {
    // FileReader also handles Firefox's page-owned Blob wrappers.
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
