export function sum(buf) {
  let total = 0;
  for (let i = 0; i < buf.length; i++) total += buf[i];
  return total;
}
