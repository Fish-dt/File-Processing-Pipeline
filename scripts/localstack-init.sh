#!/usr/bin/env bash
# scripts/localstack-init.sh
# Runs once LocalStack is ready. Creates S3 bucket + SQS queues for local dev.

set -e

AWS="aws --endpoint-url=http://localstack:4566 --region us-east-1 \
     --no-sign-request \
     --output json"

echo "Creating S3 bucket..."
$AWS s3 mb s3://file-pipeline-uploads 2>/dev/null || echo "Bucket already exists"
$AWS s3api put-bucket-cors \
  --bucket file-pipeline-uploads \
  --cors-configuration '{
    "CORSRules":[{
      "AllowedOrigins":["*"],
      "AllowedMethods":["GET","PUT","POST"],
      "AllowedHeaders":["*"],
      "MaxAgeSeconds":3000
    }]
  }'

echo "Creating SQS queues..."
$AWS sqs create-queue \
  --queue-name file-processing.fifo \
  --attributes FifoQueue=true,ContentBasedDeduplication=false,VisibilityTimeout=300 \
  2>/dev/null || echo "Main queue already exists"

$AWS sqs create-queue \
  --queue-name file-processing-dlq.fifo \
  --attributes FifoQueue=true,ContentBasedDeduplication=false \
  2>/dev/null || echo "DLQ already exists"

echo "LocalStack init complete ✓"