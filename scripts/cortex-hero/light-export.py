"""Prepare the existing model's transparent light appearance poster."""
from pathlib import Path
import numpy as np
from PIL import Image
from scipy.ndimage import distance_transform_edt
p=Path(__file__).resolve().parent
a=np.asarray(Image.open(p/'Cortex-Shared-Surface.png').convert('RGB'))
m=np.asarray(Image.open(p/'silhouette.png').convert('RGBA'))[...,3]
d=distance_transform_edt(m<16)
q=np.clip((d-2)/62.,0,1);q=(1-q*q*(3-2*q))**2;q[m>0]=1
yy,xx=np.indices(m.shape);rim=np.minimum.reduce([yy,xx,m.shape[0]-1-yy,m.shape[1]-1-xx])
q*=np.clip((rim-6)/45.,0,1)
rgba=np.concatenate([a,np.round(255*q)[...,None].astype('uint8')],axis=-1)
Image.fromarray(rgba).save(p/'fallback-light.webp',quality=87,method=6)
