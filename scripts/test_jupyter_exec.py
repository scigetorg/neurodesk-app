"""Wire format regression tests for the TinyRange Jupyter e2e helper."""

import json
import struct
import unittest
from unittest.mock import patch

from scripts import jupyter_exec


class KernelMessageTests(unittest.TestCase):
    def setUp(self):
        self.message = {
            'channel': 'iopub',
            'header': {'msg_type': 'status'},
            'parent_header': {},
            'metadata': {},
            'content': {'execution_state': 'idle'},
        }

    def test_text_frame(self):
        decoded, protocol = jupyter_exec._decode_msg(json.dumps(self.message))
        self.assertEqual(decoded, self.message)
        self.assertEqual(protocol, 'legacy')

    def test_v1_binary_frame(self):
        parts = [
            b'iopub',
            json.dumps(self.message['header']).encode(),
            b'{}',
            b'{}',
            json.dumps(self.message['content']).encode(),
        ]
        offsets = [8 * (len(parts) + 2)]
        for part in parts:
            offsets.append(offsets[-1] + len(part))
        frame = struct.pack('<7Q', len(offsets), *offsets) + b''.join(parts)

        # json.loads(frame) raises the CI's utf-32-le error at bytes 56-59.
        decoded, protocol = jupyter_exec._decode_msg(frame)
        self.assertEqual(decoded, self.message)
        self.assertEqual(protocol, 'v1.kernel.websocket.jupyter.org')

    def test_v1_execute_request_round_trip(self):
        message = dict(self.message, channel='shell')
        frame = jupyter_exec._encode_v1_msg(message)
        self.assertEqual(struct.unpack_from('<2Q', frame), (6, 56))
        decoded, protocol = jupyter_exec._decode_msg(frame)
        self.assertEqual(decoded, message)
        self.assertEqual(protocol, 'v1.kernel.websocket.jupyter.org')

    def test_legacy_binary_frame_with_buffer(self):
        payload = json.dumps(self.message).encode()
        frame = struct.pack('!3I', 2, 12, 12 + len(payload)) + payload + b'\x00\xff'
        decoded, protocol = jupyter_exec._decode_msg(frame)
        self.assertEqual(decoded, self.message)
        self.assertEqual(protocol, 'legacy')

    def test_run_accepts_v1_idle_and_sends_v1_request(self):
        idle_template = self.message

        class FakeResponse:
            def raise_for_status(self):
                pass

            def json(self):
                return {'id': 'kernel-1'}

        class FakeSocket:
            def __init__(self, idle_message):
                self.messages = [jupyter_exec._encode_v1_msg(idle_message)]
                self.sent = None

            def settimeout(self, _timeout):
                pass

            def recv(self):
                return self.messages.pop(0)

            def send_binary(self, frame):
                self.sent = frame
                request, _ = jupyter_exec._decode_msg(frame)
                idle = dict(
                    idle_template,
                    parent_header={'msg_id': request['header']['msg_id']},
                )
                self.messages.append(jupyter_exec._encode_v1_msg(idle))

            def close(self):
                pass

        socket = FakeSocket(self.message)
        with patch.object(jupyter_exec.requests, 'post', return_value=FakeResponse()), \
             patch.object(jupyter_exec.requests, 'delete'), \
             patch.object(jupyter_exec.websocket, 'create_connection', return_value=socket):
            self.assertEqual(jupyter_exec.run('http://127.0.0.1:8888', 'token', '1 + 1'), 0)

        sent, protocol = jupyter_exec._decode_msg(socket.sent)
        self.assertEqual(protocol, 'v1.kernel.websocket.jupyter.org')
        self.assertEqual(sent['content']['code'], '1 + 1')


if __name__ == '__main__':
    unittest.main()
