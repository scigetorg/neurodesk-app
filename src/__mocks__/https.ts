import { EventEmitter } from 'events';
import { Readable } from 'stream';

// Answer after end(), so all the request listeners have been attached.
export const request = jest.fn();

interface IReply {
  status?: number;
  location?: string;
  body?: string | Buffer[];
  timeout?: boolean;
  error?: Error;
}

export function reply({
  status = 200,
  location,
  body = '',
  timeout,
  error
}: IReply) {
  const req = Object.assign(new EventEmitter(), {
    destroy: jest.fn(),
    end: jest.fn()
  });
  request.mockImplementationOnce((_url, _options, respond) => {
    req.end.mockImplementation(() =>
      setImmediate(() => {
        if (timeout) return req.emit('timeout');
        if (error) return req.emit('error', error);
        const chunks = typeof body === 'string' ? [Buffer.from(body)] : body;
        respond(
          Object.assign(Readable.from(chunks, { objectMode: false }), {
            statusCode: status,
            headers: location ? { location } : {}
          })
        );
      })
    );
    return req;
  });
  return req;
}
