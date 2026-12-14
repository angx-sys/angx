# Letting other devices reach a base

A firewall on a device can stop other devices from reaching it. If a check-in or a sync does not connect, allow the two ports below on the device that serves.

1. The base's port (TCP). The base screen shows it after the address, for example 192.168.4.1:41833. The base keeps the same port each time it starts.

On Ubuntu with ufw, for that example: sudo ufw allow 41833/tcp

2. Sync (UDP). Sync uses the ports 49737 to 49742.

On Ubuntu with ufw: sudo ufw allow 49737:49742/udp

These ports let other devices on the network reach this one. Open them only on a trusted network.
