// src/__tests__/upload.test.js
/**
 * Integration tests for the file upload API.
 * Uses jest + supertest.
 *
 * These tests mock AWS services and the DB so no real infrastructure is needed.
 */

const request = require('supertest');
const path    = require('path');
const fs      = require('fs');

// -- Mocks ----------------------------------------------------------------

jest.mock('../db', () => ({
  query: jest.fn(),
  transaction: jest.fn(fn => fn({ query: jest.fn() })),
}));

jest.mock('../services/s3', () => ({
  uploadBuffer:    jest.fn().mockResolvedValue('uploads/test/job-123/file.jpg'),
  getPresignedUrl: jest.fn().mockResolvedValue('https://s3.example.com/presigned'),
}));

jest.mock('../services/sqs', () => ({
  enqueueJob:    jest.fn().mockResolvedValue('sqs-msg-456'),
  getQueueDepth: jest.fn().mockResolvedValue({ visible: 0, inFlight: 0 }),
}));

jest.mock('../services/notifier', () => ({
  registerWsClient: jest.fn(),
  notify:           jest.fn(),
}));

// -- Setup ----------------------------------------------------------------

const db  = require('../db');
const { app } = require('../server');

const DEMO_USER = { id: 'user-1', email: 'test@example.com', name: 'Test User' };
const AUTH      = 'Bearer dev:user-1';

beforeEach(() => {
  jest.clearAllMocks();
  // Default: auth middleware finds the user
  db.query.mockImplementation((sql) => {
    if (sql.includes('SELECT id, email, name FROM users')) {
      return Promise.resolve({ rows: [DEMO_USER], rowCount: 1 });
    }
    if (sql.includes('UPDATE jobs SET sqs_message_id')) {
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    if (sql.includes('INSERT INTO jobs')) {
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  });
});

// -- Tests ----------------------------------------------------------------

describe('POST /api/upload', () => {
  it('returns 401 without auth', async () => {
    const res = await request(app).post('/api/upload');
    expect(res.status).toBe(401);
  });

  it('returns 400 with no files', async () => {
    const res = await request(app)
      .post('/api/upload')
      .set('Authorization', AUTH);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/No files/);
  });

  it('uploads a JPEG and returns 202 with job info', async () => {
    const fixture = Buffer.from('fake-jpeg-data');
    const res = await request(app)
      .post('/api/upload')
      .set('Authorization', AUTH)
      .attach('files', fixture, { filename: 'photo.jpg', contentType: 'image/jpeg' });

    expect(res.status).toBe(202);
    expect(res.body.jobs).toHaveLength(1);
    expect(res.body.jobs[0].status).toBe('queued');
    expect(res.body.jobs[0].originalName).toBe('photo.jpg');
  });

  it('rejects disallowed MIME type', async () => {
    const fixture = Buffer.from('fake-exe');
    const res = await request(app)
      .post('/api/upload')
      .set('Authorization', AUTH)
      .attach('files', fixture, { filename: 'virus.exe', contentType: 'application/octet-stream' });

    // Multer rejects at fileFilter level — Express turns this into a 500 from our error handler
    expect(res.status).toBeGreaterThanOrEqual(400);
  });

  it('uploads multiple files', async () => {
    const buf = Buffer.from('fake');
    const res = await request(app)
      .post('/api/upload')
      .set('Authorization', AUTH)
      .attach('files', buf, { filename: 'a.jpg', contentType: 'image/jpeg' })
      .attach('files', buf, { filename: 'b.jpg', contentType: 'image/jpeg' });

    expect(res.status).toBe(202);
    expect(res.body.jobs).toHaveLength(2);
  });
});

describe('GET /health', () => {
  it('returns 200 ok', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ '?column?': 1 }] });
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });
});