// src/__tests__/worker.test.js
/**
 * Unit tests for the worker message processing logic.
 */

jest.mock('../db');
jest.mock('../services/sqs');
jest.mock('../services/s3');
jest.mock('../services/notifier');
jest.mock('../services/processor');

const db        = require('../db');
const sqs       = require('../services/sqs');
const notifier  = require('../services/notifier');
const { processFile } = require('../services/processor');

// We test the processMessage function in isolation
// Since it's a local function in the worker, we extract the logic here for testability
const { processMessage } = require('./helpers/workerHelper');

describe('Worker: processMessage', () => {
  const baseMessage = {
    Body: JSON.stringify({
      jobId: 'job-1',
      userId: 'user-1',
      s3Key: 'uploads/user-1/job-1/photo.jpg',
      mimeType: 'image/jpeg',
      originalName: 'photo.jpg',
    }),
    ReceiptHandle: 'receipt-abc',
    Attributes: { ApproximateReceiveCount: '1' },
  };

  const dbJob = {
    id: 'job-1',
    status: 'queued',
    user_email: 'user@example.com',
    user_name: 'Test User',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    db.query.mockResolvedValue({ rows: [dbJob] });
    db.transaction.mockImplementation(fn => fn({ query: jest.fn() }));
    sqs.deleteMessage.mockResolvedValue();
    sqs.extendVisibility.mockResolvedValue();
    sqs.sendToDLQ.mockResolvedValue();
    notifier.notify.mockResolvedValue();
  });

  it('processes a message successfully', async () => {
    const results = [
      { result_type: 'thumbnail', s3_key: 'processed/thumb.webp', payload: { width: 320, height: 240 } },
    ];
    processFile.mockResolvedValue(results);

    await processMessage(baseMessage);

    expect(processFile).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'job-1' }));
    expect(sqs.deleteMessage).toHaveBeenCalledWith('receipt-abc');
    expect(notifier.notify).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' }));
  });

  it('discards malformed message body', async () => {
    const badMessage = { ...baseMessage, Body: 'not json', ReceiptHandle: 'r' };
    await processMessage(badMessage);
    expect(sqs.deleteMessage).toHaveBeenCalledWith('r');
    expect(processFile).not.toHaveBeenCalled();
  });

  it('discards duplicate completed job', async () => {
    db.query.mockResolvedValue({ rows: [{ ...dbJob, status: 'completed' }] });
    await processMessage(baseMessage);
    expect(processFile).not.toHaveBeenCalled();
    expect(sqs.deleteMessage).toHaveBeenCalled();
  });

  it('sends to DLQ after MAX_RETRIES exhausted', async () => {
    processFile.mockRejectedValue(new Error('sharp: corrupt file'));
    const exhaustedMessage = {
      ...baseMessage,
      Attributes: { ApproximateReceiveCount: '3' },
    };

    await processMessage(exhaustedMessage);

    expect(sqs.sendToDLQ).toHaveBeenCalled();
    expect(sqs.deleteMessage).toHaveBeenCalled();
    expect(notifier.notify).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
  });

  it('does NOT delete message on first failure (lets SQS retry)', async () => {
    processFile.mockRejectedValue(new Error('temporary error'));
    const firstAttempt = { ...baseMessage, Attributes: { ApproximateReceiveCount: '1' } };

    await processMessage(firstAttempt);

    expect(sqs.deleteMessage).not.toHaveBeenCalled();
    expect(sqs.sendToDLQ).not.toHaveBeenCalled();
  });
});