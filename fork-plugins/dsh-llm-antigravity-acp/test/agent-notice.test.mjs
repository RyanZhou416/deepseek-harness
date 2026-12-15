import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyAgentNotice } from '../src/conversation.js';

test('classifyAgentNotice turns streamed mid-stream INVALID_ARGUMENT (code 400) notice into retryable TRANSPORT error across chunks', () => {
    assert.deepEqual(classifyAgentNotice('\n⚠ ', false), { kind: 'hold' });
    assert.deepEqual(classifyAgentNotice('\n⚠ INVALID_', false), { kind: 'hold' });
    assert.deepEqual(classifyAgentNotice('\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid', false), { kind: 'hold' });
    assert.deepEqual(
        classifyAgentNotice('\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.\n', false),
        { kind: 'error', code: 'TRANSPORT', message: 'INVALID_ARGUMENT (code 400): Request contains an invalid argument.' },
    );
    assert.deepEqual(
        classifyAgentNotice('⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.', true),
        { kind: 'error', code: 'TRANSPORT', message: 'INVALID_ARGUMENT (code 400): Request contains an invalid argument.' },
    );
});

test('classifyAgentNotice does not misclassify unrelated INVALID_ARGUMENT details or unmarked prose as transient TRANSPORT', () => {
    assert.deepEqual(
        classifyAgentNotice('⚠ INVALID_ARGUMENT (code 400): Unsupported image mime type.\n', false),
        { kind: 'emit' },
    );
    assert.deepEqual(
        classifyAgentNotice('INVALID_ARGUMENT (code 400): Request contains an invalid argument.', true),
        { kind: 'emit' },
    );
});

test('classifyAgentNotice classifies RESOURCE_EXHAUSTED, INTERNAL, UNAVAILABLE, DEADLINE_EXCEEDED, and discarded generation notices', () => {
    assert.deepEqual(
        classifyAgentNotice('\n⚠ RESOURCE_EXHAUSTED (code 429): quota\n', false),
        { kind: 'error', code: 'RATE_LIMIT', message: 'RESOURCE_EXHAUSTED (code 429): quota' },
    );
    assert.deepEqual(
        classifyAgentNotice('\n⚠ INTERNAL (code 500): backend error\n', false),
        { kind: 'error', code: 'SERVER', message: 'INTERNAL (code 500): backend error' },
    );
    assert.deepEqual(
        classifyAgentNotice('\n⚠ UNAVAILABLE (code 503): service unavailable\n', false),
        { kind: 'error', code: 'SERVER', message: 'UNAVAILABLE (code 503): service unavailable' },
    );
    assert.deepEqual(
        classifyAgentNotice('\n⚠ DEADLINE_EXCEEDED (code 504): timed out\n', false),
        { kind: 'error', code: 'TIMEOUT', message: 'DEADLINE_EXCEEDED (code 504): timed out' },
    );
    assert.deepEqual(
        classifyAgentNotice('⚠ A response attempt was discarded due to a generation error.', true),
        { kind: 'error', code: 'TRANSPORT', message: 'A response attempt was discarded due to a generation error.' },
    );
});
