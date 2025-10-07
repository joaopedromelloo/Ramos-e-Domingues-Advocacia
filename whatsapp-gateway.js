// --- WHATSAPP GATEWAY UNIFICADO ---
// Este arquivo conecta-se ao WhatsApp usando @wppconnect e atua como uma ponte para o nosso servidor.

import wppconnect from '@wppconnect-team/wppconnect';
import fetch from 'node-fetch';

// IMPORTANTE: A URL do backend agora é configurada via variáveis de ambiente para segurança e flexibilidade.
// No ambiente da Render, crie uma variável de ambiente chamada BACKEND_URL com o valor da URL do seu serviço.
// Exemplo: 'https://chatbot-jzf-server.onrender.com'
const BACKEND_URL = process.env.BACKEND_URL || 'http://localhost:3000';

if (!process.env.BACKEND_URL) {
  console.warn('AVISO: A variável de ambiente BACKEND_URL não está definida. Usando http://localhost:3000 como padrão. Isso pode não funcionar em produção.');
}

console.log(`Gateway iniciado. Tentando conectar ao backend em: ${BACKEND_URL}`);

// Função para sincronizar contatos de forma robusta
const syncContacts = async (client) => {
  try {
    console.log('[Gateway] Iniciando sincronização de contatos do WhatsApp...');
    const allContacts = await client.getAllContacts();
    const formattedContacts = allContacts
      .filter(c => c.isUser && !c.isMe && c.id.server === 'c.us') // Apenas contatos de usuários
      .map(c => ({
        userId: c.id._serialized,
        userName: c.name || c.pushname || c.id.user,
      }));
    
    console.log(`[Gateway] Encontrados ${allContacts.length} contatos no total, ${formattedContacts.length} são usuários válidos para sincronização.`);

    const syncResponse = await fetch(`${BACKEND_URL}/api/gateway/sync-contacts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contacts: formattedContacts })
    });
    
    if (syncResponse.ok) {
        console.log(`[Gateway] Sincronização BEM-SUCEDIDA de ${formattedContacts.length} contatos com o servidor.`);
    } else {
        console.error(`[Gateway] FALHA ao sincronizar contatos com o servidor. Status: ${syncResponse.status} - ${syncResponse.statusText}`);
    }

  } catch (error) {
    console.error('[Gateway] Erro CRÍTICO durante a sincronização de contatos:', error.message);
  }
};


wppconnect
  .create({
    session: 'jzf-chatbot-session', // Nome da sessão
    catchQR: (base64Qr, asciiQR) => {
      console.log('--- ESCANEIE O QR CODE ABAIXO COM SEU WHATSAPP ---');
      console.log(asciiQR); // Mostra o QR Code no terminal
      console.log('--- QR CODE GERADO ---');
    },
    statusFind: (statusSession, session) => {
        console.log('Status da Sessão:', statusSession);
        console.log('Nome da Sessão:', session);
    },
    headless: 'new',
    puppeteerOptions: {
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
        ]
    },
    logQR: false,
  })
  .then((client) => start(client))
  .catch((error) => console.log('ERRO AO CRIAR CLIENTE:', error));


async function start(client) {
  console.log('Cliente WhatsApp conectado e pronto para receber mensagens!');
  
  // Sincroniza os contatos ao iniciar e depois periodicamente
  await syncContacts(client);
  setInterval(() => syncContacts(client), 15 * 60 * 1000); // Sincroniza a cada 15 minutos

  // Polling para buscar mensagens enviadas pelo atendente
  setInterval(async () => {
    try {
        const response = await fetch(`${BACKEND_URL}/api/gateway/poll-outbound`);
        if (response.status === 200) {
            const messages = await response.json();
            for (const msg of messages) {
                if (msg.file && msg.file.data) {
                    console.log(`[Gateway] Enviando ARQUIVO para ${msg.userId}`);
                    const base64Data = `data:${msg.file.type};base64,${msg.file.data}`;
                    // Para arquivos, a legenda (caption) é o campo `text` da mensagem
                    await client.sendFile(msg.userId, base64Data, msg.file.name, msg.text || '');
                } else if (msg.text) {
                    console.log(`[Gateway] Enviando mensagem de texto para ${msg.userId}`);
                    await client.sendText(msg.userId, msg.text);
                }
                await new Promise(r => setTimeout(r, 250)); // Pequeno delay entre envios
            }
        }
    } catch (error) {
        // Silencia erros de timeout ou conexão, pois são esperados em polling
        if (error.code !== 'ECONNRESET' && error.code !== 'ETIMEDOUT') {
           console.error('[Gateway] Erro ao buscar mensagens de saída:', error.message);
        }
    }
  }, 3000); // Verifica a cada 3 segundos

  client.onMessage(async (message) => {
    // CORREÇÃO: A verificação de `hasMedia` ou `type` deve acontecer antes para evitar descartar áudios.
    // Ignora mensagens de grupos, status e as próprias mensagens do bot.
    const hasContent = message.body || message.hasMedia || ['image', 'audio', 'ptt', 'video', 'document'].includes(message.type);
    if (message.isGroupMsg || message.from === 'status@broadcast' || !hasContent || message.fromMe) {
        return;
    }

    const userId = message.from;
    const userName = message.notifyName || message.sender.pushname || userId;
    
    let userInput = message.body || '';
    let filePayload = null;
    let gatewayError = false;
    
    // --- LÓGICA DE DETECÇÃO DE MÍDIA ATUALIZADA E ROBUSTA ---
    const isMedia = message.hasMedia || ['image', 'audio', 'ptt', 'video', 'document'].includes(message.type);

    if (isMedia) {
        userInput = message.caption || ''; // Usa a legenda como texto principal da mensagem
        console.log(`[Gateway] Mídia detectada (${message.type}). Decriptando para ${userName}...`);
        try {
            const mediaBuffer = await client.decryptFile(message);
            
            if (mediaBuffer) {
                const base64Data = mediaBuffer.toString('base64');
                filePayload = {
                    name: message.filename || `${message.type}-${Date.now()}.${message.mimetype.split('/')[1] || 'bin'}`,
                    type: message.mimetype,
                    data: base64Data
                };
                console.log(`[Gateway] Mídia decriptada com sucesso: ${filePayload.name}`);
            } else {
                throw new Error("A descriptografia retornou um buffer vazio ou nulo.");
            }
        } catch (e) {
            console.error(`[Gateway] Erro CRÍTICO ao decriptar mídia de ${userName}:`, e.message);
            gatewayError = true;
            userInput = `[Mídia (${message.type}) não pôde ser carregada]`;
            filePayload = null;
        }
    }
    // Fallback para vazamento de thumbnail: se não foi identificado como mídia, mas o corpo parece ser,
    // ainda tratamos como um erro de mídia para não poluir o chat com texto base64.
    else if (typeof userInput === 'string' && userInput.startsWith('/9j/')) {
        console.warn(`[Gateway] Detectado vazamento de thumbnail em mensagem de texto para ${userName}. Bloqueando.`);
        userInput = `[Mídia (imagem) não pôde ser carregada]`;
        gatewayError = true;
        filePayload = null;
    }

    const payload = {
        userId,
        userName,
        userInput,
        file: filePayload,
        gatewayError,
    };

    console.log(`Mensagem de ${userName} (${userId}) recebida. Encaminhando para o backend...`);
    
    try {
      // Envia o payload unificado para o webhook do servidor principal
      const response = await fetch(`${BACKEND_URL}/api/whatsapp-webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      
      if (!response.ok) {
        const errorBody = await response.text();
        throw new Error(`Erro no backend: ${response.status} ${response.statusText}. Resposta: ${errorBody}`);
      }
      
      const data = await response.json();
      
      // Envia as respostas do backend de volta para o usuário
      if (data.replies && data.replies.length > 0) {
        console.log(`Backend respondeu. Enviando ${data.replies.length} mensagem(ns) para ${userId}...`);
        for (const replyText of data.replies) {
          await client.sendText(userId, replyText);
          await new Promise(r => setTimeout(r, 750)); 
        }
      }

    } catch (error) {
      console.error('Erro ao comunicar com o servidor de backend:', error);
      await client.sendText(userId, "Desculpe, estou enfrentando um problema técnico no momento. Por favor, tente novamente mais tarde.");
    }
  });
}
