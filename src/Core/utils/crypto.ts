import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';

const ALGORITHM = 'aes-256-cbc';
const IV_LENGTH = 16;

function hashKey(key: string): Buffer {
    return createHash('sha256').update(key, 'utf-8').digest();
}

export function encrypt(text: string, key: string, algo = ALGORITHM, ivLength = IV_LENGTH): string {
    const iv = randomBytes(ivLength);
    const hashedKey = hashKey(key);
    const cipher = createCipheriv(algo, hashedKey, iv);
    let encrypted = cipher.update(text, 'utf-8', 'hex');
    encrypted += cipher.final('hex');
    return iv.toString('hex') + encrypted;
}

export function decrypt(encryptedText: string, key: string, algo = ALGORITHM, ivLength = IV_LENGTH): string {
    const iv = Buffer.from(encryptedText.slice(0, ivLength * 2), 'hex');
    const encryptedData = encryptedText.slice(ivLength * 2);
    const hashedKey = hashKey(key);

    const decipher = createDecipheriv(algo, hashedKey, iv);
    let decrypted = decipher.update(encryptedData, 'hex', 'utf-8');
    decrypted += decipher.final('utf-8');

    return decrypted;
}
