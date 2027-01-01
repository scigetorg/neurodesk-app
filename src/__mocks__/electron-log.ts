const log: any = {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
  verbose: jest.fn(),
  silly: jest.fn(),
  transports: {
    file: { level: 'info' },
    console: { level: 'info' }
  }
};
log.scope = jest.fn(() => log);

export default log;
