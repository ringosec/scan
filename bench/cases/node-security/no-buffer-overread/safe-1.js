export const magic = (buf) => (buf.length >= 4 ? buf.readUInt32BE(0) : null);
