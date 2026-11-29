const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');

const app = express();
app.use(express.json({limit:'200kb'}));
const allowedOrigin = process.env.FRONTEND_ORIGIN || 'https://smartfassion.github.io';
app.use(cors({origin: allowedOrigin, methods:['GET','POST','PATCH','OPTIONS'], allowedHeaders:['Content-Type','Authorization']}));

if (!process.env.FIREBASE_PROJECT_ID || !process.env.FIREBASE_CLIENT_EMAIL || !process.env.FIREBASE_PRIVATE_KEY) {
  console.error('Firebase Admin environment variables are missing');
} else {
  admin.initializeApp({credential: admin.credential.cert({
    projectId: process.env.FIREBASE_PROJECT_ID,
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g,'\n')
  })});
}
const db = admin.apps.length ? admin.firestore() : null;
const bkBase = 'https://api.businesskoro.com/api/v1/storefront';
function bkHeaders(){
  if(!process.env.BUSINESS_KORO_API_KEY) throw new Error('Business Koro API key is not configured');
  const h={'x-api-key':process.env.BUSINESS_KORO_API_KEY,'Content-Type':'application/json'};
  if(process.env.BUSINESS_KORO_DOMAIN) h['x-domain']=process.env.BUSINESS_KORO_DOMAIN;
  return h;
}
async function requireAdmin(req,res,next){
  try{
    if(!admin.apps.length || !db) return res.status(503).json({error:'Firebase Admin is not configured'});
    const authHeader=req.headers.authorization||'';
    if(!authHeader.startsWith('Bearer ')) return res.status(401).json({error:'Login required'});
    const decoded=await admin.auth().verifyIdToken(authHeader.slice(7));
    const email=(decoded.email||'').toLowerCase();
    const allow=(process.env.ADMIN_EMAILS||'').split(',').map(x=>x.trim().toLowerCase()).filter(Boolean);
    if(!decoded.email_verified || !allow.includes(email)) return res.status(403).json({error:'Verified, approved admin only'});
    req.adminUser=decoded;next();
  }catch(e){return res.status(401).json({error:'Admin authentication failed'});}
}
app.get('/api/health',(req,res)=>res.json({ok:true,service:'Smart Fashion & Gadgets API'}));
app.get('/api/products',async(req,res)=>{
 try{
  const r=await fetch(`${bkBase}/products`,{headers:bkHeaders()});
  const raw=await r.json(); if(!r.ok) return res.status(r.status).json({error:raw.message||'Business Koro products failed'});
  const overrides=db?await db.collection('priceOverrides').get():null;
  const map={}; if(overrides) overrides.forEach(d=>map[d.id]=d.data().price);
  const data=(raw.data||[]).map(p=>({...p,price:map[p.id]??p.suggestedPrice}));
  res.json({data,deliveryCharges:raw.deliveryCharges||{insideDhaka:70,outsideDhaka:130}});
 }catch(e){res.status(502).json({error:e.message||'Products API failed'});}
});
app.patch('/api/products/:id/price',requireAdmin,async(req,res)=>{
 try{
  const price=Number(req.body.price);if(!Number.isFinite(price)||price<=0) return res.status(400).json({error:'Invalid price'});
  await db.collection('priceOverrides').doc(String(req.params.id)).set({price,updatedAt:admin.firestore.FieldValue.serverTimestamp(),updatedBy:req.adminUser.email});
  res.json({ok:true,price,note:'Website price override saved. Business Koro suggestedPrice itself was not changed.'});
 }catch(e){res.status(500).json({error:'Price save failed'});}
});
app.post('/api/orders',async(req,res)=>{
 try{
  const b=req.body||{};const required=['productId','customerName','customerPhone','customerAddress','sellingPrice'];
  if(required.some(k=>b[k]===undefined||b[k]===null||String(b[k]).trim()==='')) return res.status(400).json({error:'Required order fields missing'});
  const payload={productId:String(b.productId),customerName:String(b.customerName).slice(0,120),customerPhone:String(b.customerPhone).slice(0,30),customerAddress:String(b.customerAddress).slice(0,500),customerDivision:String(b.customerDivision||'Dhaka'),customerDistrict:String(b.customerDistrict||'Dhaka'),customerArea:String(b.customerArea||''),sellingPrice:Number(b.sellingPrice),deliveryChargePaidByCustomer:b.deliveryChargePaidByCustomer!==false,customerNote:String(b.customerNote||'').slice(0,500)};
  const r=await fetch(`${bkBase}/orders`,{method:'POST',headers:bkHeaders(),body:JSON.stringify(payload)});
  const result=await r.json().catch(()=>({}));if(!r.ok)return res.status(r.status).json({error:result.message||result.error||'Business Koro order failed'});
  res.status(201).json(result);
 }catch(e){res.status(502).json({error:e.message||'Order submission failed'});}
});
app.use((req,res)=>res.status(404).json({error:'Not found'}));
const port=process.env.PORT||10000;app.listen(port,()=>console.log(`API running on ${port}`));
