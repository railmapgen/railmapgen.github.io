import rmgRuntime from '@railmapgen/rmg-runtime';

export const downloadAs = (filename: string, type: string, data: BlobPart) =>
    rmgRuntime.downloadAs(filename, type, data);

export const downloadBlobAs = (filename: string, blob: Blob) => rmgRuntime.downloadBlobAs(filename, blob);
