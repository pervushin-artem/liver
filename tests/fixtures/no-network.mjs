// Сторож сети (node --import): любое подключение или запрос имени — выход с кодом 3. Модель прав Node
// (--permission) сеть не закрывает, поэтому за решателем Windows следит он (tests/test-windows-part.mjs).
import dgram from "node:dgram";
import dns from "node:dns";
import net from "node:net";

const refuse = () => { process.stderr.write("no-network: attempt\n"); process.exit(3); };
net.Socket.prototype.connect = refuse;
net.Server.prototype.listen = refuse;
dgram.createSocket = refuse;
dns.lookup = refuse;
globalThis.fetch = refuse;
