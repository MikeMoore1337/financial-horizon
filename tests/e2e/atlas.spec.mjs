import {test, expect} from '@playwright/test';
import {observe,visitGuest,view} from './helpers.mjs';

test('Atlas: settings shortcuts are available before focus and move focus without changing records',async({page,context},info)=>{
 await observe(context,page);
 await visitGuest(page);
 for(const width of [393,1440]){
   await page.setViewportSize({width,height:852});
   for(const name of ['overview','calendar','obligations','loans','settings']){
     await view(page,name);
     await expect(page.locator('#main')).toBeVisible();
     expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1)).toBe(true);
     await page.screenshot({path:info.outputPath(name+'-'+width+'.png')});
   }
   const jump=page.locator('.atlas-jump select');
   await expect(jump.locator('option[value="categories"]')).toHaveCount(1);
   await jump.selectOption('categories');
   const target=page.locator('[data-settings-card="categories"]');
   await expect(target).toBeFocused();
   await expect(target).toBeInViewport();
 }
});