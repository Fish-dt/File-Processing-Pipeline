const {
    SQSClient,
    SendMessageCommand,
    ReceiveMessageCommand,
    DeleteMessageCommand,
    ChangeMessageVisibilityCommand,
    GetQueueAttributesCommand,
  } = require('@aws-sdk/client-sqs');
  const logger = require('../utils/logger');
  
  const sqs = new SQSClient({
    region: process.env.AWS_REGION,
    ...(process.env.NODE_ENV === 'development' && {
      endpoint: process.env.SQS_ENDPOINT || 'http://localhost:4566',
    }),
  });
  
  const QUEUE_URL = process.env.SQS_QUEUE_URL;
  const DLQ_URL   = process.env.SQS_DLQ_URL;
  
  /**
   * Enqueue a file processing job.
   * @param {{ jobId: string, userId: string, s3Key: string, mimeType: string, originalName: string }} payload
   */
  async function enqueueJob(payload) {
    const res = await sqs.send(new SendMessageCommand({
      QueueUrl: QUEUE_URL,
      MessageBody: JSON.stringify(payload),
      MessageGroupId: payload.userId,           // FIFO fairness per user (if FIFO queue)
      MessageDeduplicationId: payload.jobId,    // idempotent re-queues
      MessageAttributes: {
        mimeType: { DataType: 'String', StringValue: payload.mimeType },
        jobId:    { DataType: 'String', StringValue: payload.jobId },
      },
    }));
  
    logger.info({ jobId: payload.jobId, messageId: res.MessageId }, 'Job enqueued');
    return res.MessageId;
  }
  
  /**
   * Long-poll for messages. Returns up to maxMessages.
   */
  async function receiveMessages(maxMessages = parseInt(process.env.SQS_MAX_MESSAGES || '10')) {
    const res = await sqs.send(new ReceiveMessageCommand({
      QueueUrl: QUEUE_URL,
      MaxNumberOfMessages: maxMessages,
      WaitTimeSeconds: parseInt(process.env.SQS_WAIT_TIME || '20'),
      VisibilityTimeout: parseInt(process.env.SQS_VISIBILITY_TIMEOUT || '300'),
      MessageAttributeNames: ['All'],
      AttributeNames: ['ApproximateReceiveCount'],
    }));
  
    return res.Messages || [];
  }
  
  /**
   * Delete a message after successful processing.
   */
  async function deleteMessage(receiptHandle) {
    await sqs.send(new DeleteMessageCommand({ QueueUrl: QUEUE_URL, ReceiptHandle: receiptHandle }));
  }
  
  /**
   * Extend visibility timeout while a long job runs.
   */
  async function extendVisibility(receiptHandle, seconds = 60) {
    await sqs.send(new ChangeMessageVisibilityCommand({
      QueueUrl: QUEUE_URL,
      ReceiptHandle: receiptHandle,
      VisibilityTimeout: seconds,
    }));
  }
  
  /**
   * Send a message to the DLQ for permanent failures.
   */
  async function sendToDLQ(payload, reason) {
    await sqs.send(new SendMessageCommand({
      QueueUrl: DLQ_URL,
      MessageBody: JSON.stringify({ ...payload, failureReason: reason, failedAt: new Date().toISOString() }),
    }));
    logger.warn({ jobId: payload.jobId, reason }, 'Job sent to DLQ');
  }
  
  /**
   * Get queue depth (ApproximateNumberOfMessages).
   */
  async function getQueueDepth() {
    const res = await sqs.send(new GetQueueAttributesCommand({
      QueueUrl: QUEUE_URL,
      AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
    }));
    return {
      visible:   parseInt(res.Attributes.ApproximateNumberOfMessages || '0'),
      inFlight: parseInt(res.Attributes.ApproximateNumberOfMessagesNotVisible || '0'),
    };
  }
  
  module.exports = { enqueueJob, receiveMessages, deleteMessage, extendVisibility, sendToDLQ, getQueueDepth };