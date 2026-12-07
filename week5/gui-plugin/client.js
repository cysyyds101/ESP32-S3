window.__ModuleLoader__.load({id:'dsh-week5-voice',factory:(require)=>{
  const React=require('react');
  function Icon(){return React.createElement('span',{'aria-hidden':true},'🎙');}
  function Page(){return React.createElement('div',{style:{height:'100%',minHeight:0,display:'flex',flexDirection:'column'}},React.createElement('iframe',{src:new URL('week5/',document.baseURI).href,title:'第5周语音实验',allow:'microphone; autoplay',style:{border:0,width:'100%',height:'100%',flex:1,background:'#f4f7fb'}}));}
  return {inject:['slots'],apply(ctx){
    ctx.effect(()=>ctx.slots.inject('main',()=>ctx.slots.register({name:'main',key:'week5-voice'},Page)),'week5: main panel');
    ctx.effect(()=>ctx.slots.inject('sidebar.panellist',()=>ctx.slots.register({name:'sidebar.panellist',id:'week5-voice',order:15,label:'第5周语音实验'},Icon)),'week5: navigation entry');
  }};
}});
