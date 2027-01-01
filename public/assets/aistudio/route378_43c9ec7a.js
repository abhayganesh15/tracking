/* Shared prototype routing helper. Public OSRM demo service: educational/non-commercial testing only.
   OSRM car-routing follows OSM roads, but is NOT a verified BMTC Route 378 bus alignment. */
(function(global){
 'use strict';
 const stops=[
  {name:'Kengeri TTMC',lat:12.91371,lng:77.48704},
  {name:'BGS Health City',lat:12.90702,lng:77.49922},
  {name:'Uttarahalli',lat:12.90657,lng:77.54392},
  {name:'Vasanthapura',lat:12.89634,lng:77.55242},
  {name:'Konanakunte Cross',lat:12.89018,lng:77.56415},
  {name:'Konanakunte',lat:12.88545,lng:77.56683},
  {name:'Jambu Savari Dinne',lat:12.86568,lng:77.58104},
  {name:'Gottigere (approx.)',lat:12.85653,lng:77.58772},
  {name:'T John College',lat:12.84934,lng:77.58825},
  {name:'CK Palya Cross',lat:12.84053,lng:77.59357},
  {name:'Hommadevanahalli',lat:12.84444,lng:77.59802},
  {name:'Bettadasanapura',lat:12.84159,lng:77.63186},
  {name:'Thogur Cross',lat:12.84343,lng:77.64421},
  {name:'Neeladri Nagar',lat:12.84156,lng:77.64791},
  {name:'Wipro Gate',lat:12.83851,lng:77.65861},
  {name:'Electronic City Bus Station',lat:12.85057,lng:77.66170}
 ];
 const CACHE='BMTC378_OSRM_ROADS_v3';
 const SERVICES=['https://router.project-osrm.org/route/v1/driving/',
                 'https://routing.openstreetmap.de/routed-car/route/v1/driving/'];
 const toRad=Math.PI/180;
 function distance(a,b){
   const dl=(b[0]-a[0])*toRad,do_=(b[1]-a[1])*toRad;
   const h=Math.sin(dl/2)**2+Math.cos(a[0]*toRad)*Math.cos(b[0]*toRad)*Math.sin(do_/2)**2;
   return 12742000*Math.asin(Math.min(1,Math.sqrt(h)));
 }
 function validPoint(p){return Array.isArray(p)&&p.length===2&&p.every(Number.isFinite)&&Math.abs(p[0])<=90&&Math.abs(p[1])<=180;}
 function makeSegment(points){
   if(!Array.isArray(points)||points.length<2||points.some(p=>!validPoint(p)))throw new Error('Invalid road path returned by routing service.');
   const cum=[0];let length=0;
   for(let i=1;i<points.length;i++){length+=distance(points[i-1],points[i]);cum.push(length)}
   if(length<12||length>35000)throw new Error('One of the road sections is invalid.');
   return {points,cum,length};
 }
 function decode(raw){
   if(!raw||!Array.isArray(raw.segments)||raw.segments.length!==stops.length-1)throw new Error('Incomplete road route data.');
   const segments=raw.segments.map(makeSegment),total=segments.reduce((s,g)=>s+g.length,0);
   if(total<15000||total>160000)throw new Error('Unexpected total road distance.');
   return {segments,total,source:'OpenStreetMap / OSRM driving-road routing'};
 }
 function extract(data){
   if(!data||data.code!=='Ok'||!data.routes?.[0]||data.routes[0].legs?.length!==stops.length-1)
     throw new Error('Routing service did not return all 15 road sections.');
   const pointsByLeg=data.routes[0].legs.map((leg)=>{
     const points=[];
     for(const step of leg.steps||[]){
       const coords=step.geometry?.coordinates;
       if(!Array.isArray(coords))continue;
       for(const xy of coords){
         if(!Array.isArray(xy)||xy.length<2||!Number.isFinite(xy[0])||!Number.isFinite(xy[1]))continue;
         const p=[Number(xy[1].toFixed(6)),Number(xy[0].toFixed(6))];
         if(!points.length||distance(points.at(-1),p)>.15)points.push(p);
       }
     }
     return points;
   });
   const packed={segments:pointsByLeg};
   decode(packed);
   return packed;
 }
 let pending=null;
 async function loadRoad(){
   if(pending)return pending;
   pending=(async()=>{
     let raw=null;
     try{raw=JSON.parse(localStorage.getItem(CACHE)||'null');}catch(e){}
     if(raw){try{return decode(raw)}catch(e){try{localStorage.removeItem(CACHE)}catch(err){}}}
     const waypoints=stops.map(s=>s.lng+','+s.lat).join(';');
     let error;
     for(const service of SERVICES){
       const ctrl=new AbortController(),timer=setTimeout(()=>ctrl.abort(),25000);
       try{
         const url=service+waypoints+'?overview=false&steps=true&geometries=geojson';
         const response=await fetch(url,{signal:ctrl.signal,mode:'cors'});
         if(!response.ok)throw new Error('Routing service HTTP '+response.status);
         raw=extract(await response.json());
         try{localStorage.setItem(CACHE,JSON.stringify(raw))}catch(e){}
         return decode(raw);
       }catch(e){error=e;console.warn('Road routing server unavailable:',service,e.message||e)}
       finally{clearTimeout(timer)}
     }
     throw new Error('Both public road routers failed ('+(error?.message||'network unavailable')+').');
   })().catch(err=>{pending=null;throw err});
   return pending;
 }
 function positionAt(segment,metres){
   const d=Math.max(0,Math.min(segment.length,Number(metres)||0));
   if(d===0)return segment.points[0].slice();
   const a=segment.cum;let lo=0,hi=a.length-1;
   while(lo+1<hi){const mid=(lo+hi)>>1;if(a[mid]<d)lo=mid;else hi=mid}
   const denom=a[hi]-a[lo];const f=denom>0?(d-a[lo])/denom:0;
   return [segment.points[lo][0]+(segment.points[hi][0]-segment.points[lo][0])*f,
           segment.points[lo][1]+(segment.points[hi][1]-segment.points[lo][1])*f];
 }
 function project(segment,lat,lng){
   // Local metre-space projection is sufficiently accurate for 1--15 km sections around Bengaluru.
   const pts=segment.points,cos=Math.cos(lat*toRad),mLat=111194.93,mLng=111194.93*cos;
   let closest=Infinity,metres=0;
   for(let i=1;i<pts.length;i++){
     const a=pts[i-1],b=pts[i],ax=(a[1]-lng)*mLng,ay=(a[0]-lat)*mLat,
       bx=(b[1]-lng)*mLng,by=(b[0]-lat)*mLat,dx=bx-ax,dy=by-ay,len2=dx*dx+dy*dy;
     const t=len2?Math.min(1,Math.max(0,-(ax*dx+ay*dy)/len2)):0,
       x=ax+t*dx,y=ay+t*dy,err=x*x+y*y;
     if(err<closest){closest=err;metres=segment.cum[i-1]+t*(segment.cum[i]-segment.cum[i-1]);}
   }
   return {metres,offRoadMetres:Math.sqrt(closest)};
 }
 function etaText(sec){
   if(!Number.isFinite(sec))return '—';
   if(sec<=5)return 'arriving';
   if(sec<60)return '~'+Math.ceil(sec/5)*5+' sec';
   return '~'+Math.ceil(sec/60)+' min';
 }
 global.Route378Road={stops,loadRoad,distance,positionAt,project,etaText};
})(window);
