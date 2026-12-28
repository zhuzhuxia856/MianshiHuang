import { chromium } from 'playwright';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root=path.dirname(fileURLToPath(import.meta.url));
const output=path.join(root,'outputs','20261021_all_samples');
const browser=await chromium.launch({channel:'msedge',headless:true,args:['--enable-unsafe-swiftshader']});
try {
  const page=await browser.newPage({viewport:{width:1250,height:1000},deviceScaleFactor:1});
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(pathToFileURL(path.join(output,'figures','interactive_3d.html')).href);
  await page.waitForFunction(()=>Boolean(document.querySelector('.js-plotly-plot')?._fullLayout?.scene),{},{timeout:30000});
  const before=await page.evaluate(()=>{
    const plot=document.querySelector('.js-plotly-plot');
    return {traces:plot.data.length,points:plot.data.filter((_,i)=>i%3===0).map(t=>t.x.length),
            mode:plot.layout.scene.aspectmode,ratio:plot.layout.scene.aspectratio,canvas:plot.querySelectorAll('canvas').length};
  });
  if(before.traces!==15 || JSON.stringify(before.points)!==JSON.stringify([947,933,914,903,893]) || before.mode!=='manual' || before.canvas<1) throw new Error(JSON.stringify(before));
  await page.locator('.updatemenu-header').first().click();
  await page.locator('.updatemenu-dropdown-button').filter({hasText:'90°'}).click();
  await page.waitForFunction(()=>document.querySelector('.js-plotly-plot').data.filter(t=>t.visible===true).length===3);
  const selected=await page.evaluate(()=>document.querySelector('.js-plotly-plot').data.filter(t=>t.visible===true).map(t=>t.name));
  if(!selected.every(name=>name.includes('90°'))) throw new Error('Wrong group selected');
  await page.locator('.updatemenu-header').first().click();
  await page.locator('.updatemenu-dropdown-button').filter({hasText:'全部五组'}).click();
  await page.waitForFunction(()=>document.querySelector('.js-plotly-plot').data.every(t=>t.visible===true));
  await page.mouse.click(30,350);
  await page.waitForTimeout(500);
  await page.screenshot({path:path.join(output,'_qa','interactive_3d.png'),fullPage:true});
  if(errors.length) throw new Error(errors.join('\n'));
  console.log(JSON.stringify({status:'PASS',...before,selectedGroupVerified:selected}));
} finally {
  await browser.close();
}
