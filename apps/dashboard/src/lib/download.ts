/** Hands a text file to the person: a download built in the browser, nothing is sent anywhere. */
export function downloadText(fileName: string, text: string, mediaType = 'text/csv'): void {
  // The byte-order mark makes Excel read the file as UTF-8 (Bahasa Indonesia text keeps its letters).
  const blob = new Blob(['﻿', text], { type: `${mediaType};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
