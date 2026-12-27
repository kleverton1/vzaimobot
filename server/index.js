import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import TelegramBot from 'node-telegram-bot-api';
const app=express();app.use(cors());app.use(express.json());
const bot=new TelegramBot(process.env.BOT_TOKEN);const channelId=process.env.CHANNEL_ID;
app.get('/health',(q,s)=>s.json({ok:true}));
app.post('/check-subscription',async(q,s)=>{try{const m=await bot.getChatMember(channelId,q.body.telegramUserId);s.json({ok:true,subscribed:['creator','administrator','member'].includes(m.status),status:m.status})}catch(e){s.status(400).json({ok:false,error:'check_failed'})}});
app.listen(process.env.PORT||3000);
