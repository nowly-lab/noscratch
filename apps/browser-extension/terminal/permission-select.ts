import type {SettingsValue} from './permissions.js';
type Mode=NonNullable<SettingsValue['providers']['slack']>;
const labels:Record<Mode,string>={off:'Off',ask:'Ask',auto:'Auto'};
export function syncPermissionSelect(select:HTMLSelectElement,mode:Mode|'inherit',inherited:Mode){
 if(document.activeElement===select)return;
 const inherit=select.querySelector<HTMLOptionElement>('option[value="inherit"]');
 const label='既定 ('+labels[inherited]+')';
 if(inherit&&inherit.textContent!==label)inherit.textContent=label;
 if(select.value!==mode)select.value=mode;
 const effective=mode==='inherit'?inherited:mode;
 if(select.dataset.mode!==effective)select.dataset.mode=effective;
 if(select.disabled)select.disabled=false;
}
