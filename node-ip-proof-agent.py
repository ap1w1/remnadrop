#!/usr/bin/env python3
"""Prove that a public IPv4 reaches this particular RemnaDrop node.

Run on the node itself. The agent never changes interface addresses or Xray config.
Only the panel should be allowed to connect to TCP port 30271.
"""

import hashlib
import hmac
import ipaddress
import json
import os
import shutil
import socket
import subprocess

PORT = 30271
MAX_REQUEST = 256


def local_ipv4_addresses():
    ip_command = shutil.which('ip')
    if not ip_command:
        raise RuntimeError('iproute2 is required')
    output = subprocess.run(
        [ip_command, '-j', '-4', 'addr', 'show'],
        check=True, capture_output=True, text=True, timeout=3,
    ).stdout
    return {
        address['local']
        for interface in json.loads(output)
        for address in interface.get('addr_info', [])
        if address.get('family') == 'inet' and address.get('local')
    }


def answer(request, destination, node_uuid, token, addresses):
    if not isinstance(request, dict):
        return {'error': 'Invalid challenge'}
    ip = request.get('ip')
    nonce = request.get('nonce')
    if request.get('nodeUuid') != node_uuid:
        return {'error': 'Wrong node'}
    try:
        if not isinstance(ip, str) or ipaddress.ip_address(ip).version != 4:
            return {'error': 'Invalid IPv4'}
    except ValueError:
        return {'error': 'Invalid IPv4'}
    if ip != destination or ip not in addresses:
        return {'error': 'IP is not assigned to this node interface'}
    if not isinstance(nonce, str) or len(nonce) != 64:
        return {'error': 'Invalid nonce'}
    try:
        bytes.fromhex(nonce)
    except ValueError:
        return {'error': 'Invalid nonce'}
    message = f'{node_uuid}:{ip}:{nonce}'.encode('ascii')
    return {'proof': hmac.new(token.encode('ascii'), message, hashlib.sha256).hexdigest()}


def serve_connection(connection, node_uuid, token):
    connection.settimeout(3)
    destination = connection.getsockname()[0]
    data = b''
    while b'\n' not in data and len(data) <= MAX_REQUEST:
        chunk = connection.recv(MAX_REQUEST + 1 - len(data))
        if not chunk:
            break
        data += chunk
    if b'\n' not in data or len(data) > MAX_REQUEST:
        return
    try:
        request = json.loads(data.split(b'\n', 1)[0])
        response = answer(request, destination, node_uuid, token, local_ipv4_addresses())
    except (ValueError, UnicodeError, OSError, RuntimeError, subprocess.SubprocessError):
        response = {'error': 'Invalid challenge or local IP check failed'}
    connection.sendall((json.dumps(response, separators=(',', ':')) + '\n').encode())


def main():
    node_uuid = os.environ['NODE_UUID']
    token = os.environ['NODE_IP_PROOF_TOKEN']
    if len(token) != 64 or any(c not in '0123456789abcdef' for c in token):
        raise SystemExit('NODE_IP_PROOF_TOKEN must be the 64-character token from the panel')
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind(('0.0.0.0', PORT))
        listener.listen(16)
        while True:
            connection, _ = listener.accept()
            with connection:
                try:
                    serve_connection(connection, node_uuid, token)
                except (OSError, socket.timeout):
                    pass


if __name__ == '__main__':
    main()
