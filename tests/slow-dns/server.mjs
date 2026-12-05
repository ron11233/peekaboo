// A DNS server for the test of slow name lookups (ticket #21). It never answers for a name that
// holds "slowtest", and says that any other name does not exist. No dependencies.
import { createSocket } from 'node:dgram';

const server = createSocket('udp4');
server.on('message', (query, from) => {
  // The question follows the 12 bytes of the header: labels, a zero byte, type and class.
  let end = 12;
  const labels = [];
  while (query[end]) {
    labels.push(query.toString('latin1', end + 1, end + 1 + query[end]));
    end += 1 + query[end];
  }
  if (labels.join('.').toLowerCase().includes('slowtest')) return;
  const answer = Buffer.from(query.subarray(0, end + 5));
  answer.writeUInt16BE(0x8183, 2); // a response: no such name
  answer.fill(0, 6, 12); // no records
  server.send(answer, from.port, from.address);
});
server.bind(53, '0.0.0.0');
