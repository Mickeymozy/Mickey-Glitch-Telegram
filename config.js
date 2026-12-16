const settings = require('./settings');
const { decrypt } = require('./lib/encryption');

const PAYMENT_CONFIG = {
    externalApiKey: settings.apiCredentials.paymentApiKey || '',
    maxTzs: 50000000,

    // Replace these placeholders before deploying the payment API.
    palmPesaApiToken: '',
    palmPesaUserId: '',
    palmPesaVendor: '',
    palmPesaWebhookUrl: 'https://mickey-pterodacty.vercel.app/api/payment/webhook',
    palmPesaWebhookSecret: '',
    appUrl: 'https://mickey-pterodacty.vercel.app',
    externalPaymentWebhookUrl: '',
    credentialEncryptionKey: settings.apiCredentials.credentialEncryptionKey || '',
    externalPaymentWebhookSecret: settings.apiCredentials.paymentWebhookSecret || ''
};

global.APIs = {
    xteam: 'https://api.xteam.xyz',
    dzx: 'https://api.dhamzxploit.my.id',
    lol: 'https://api.lolhuman.xyz',
    violetics: 'https://violetics.pw',
    neoxr: 'https://api.neoxr.my.id',
    zenzapis: 'https://zenzapis.xyz',
    akuari: 'https://api.akuari.my.id',
    akuari2: 'https://apimu.my.id',
    nrtm: 'https://fg-nrtm.ddns.net',
    bg: 'http://bochil.ddns.net',
    fgmods: 'https://api-fgmods.ddns.net'
};

global.APIKeys = {
    'https://api.xteam.xyz': settings.apiCredentials.xteam || '',
    'https://api.lolhuman.xyz': settings.apiCredentials.lolhuman || '',
    'https://api.neoxr.my.id': settings.apiCredentials.neoxr || '',
    'https://violetics.pw': settings.apiCredentials.violetics || '',
    'https://zenzapis.xyz': settings.apiCredentials.zenz || '',
    'https://api-fgmods.ddns.net': settings.apiCredentials.fgmods || ''
};

// OpenAI Configuration (encrypted API key)
global.OPENAI_CONFIG = {
    encryptedKey: settings.apiCredentials.openAIEncryptedKey || '',
    model: 'gpt-3.5-turbo',
    systemPrompt: 'You are Mickdady a helpful WhatsApp chatbot assistant. Be concise and friendly.',

    get apiKey() {
        try {
            return decrypt(this.encryptedKey);
        } catch (e) {
            console.error('Failed to decrypt API key');
            return null;
        }
    }
};

module.exports = {
    WARN_COUNT: 3,
    PAYMENT_CONFIG,
    domain: global.domain,
    plta: global.plta,
    eggs: global.eggs,
    locc: global.locc,
    nestId: global.nestId,
    APIs: global.APIs,
    APIKeys: global.APIKeys,
    OPENAI_CONFIG: global.OPENAI_CONFIG
};