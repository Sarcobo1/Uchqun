import AsyncStorage from '@react-native-async-storage/async-storage';
import {makeAutoObservable, runInAction} from 'mobx';

/** The plan the user picked in the local (ungated) build. */
export type LocalPlan = 'basic' | 'plus';

export const LOCAL_PLAN_KEY = 'uchqun.localPlan';

class LocalPlanStore {
  plan: LocalPlan = 'basic';

  constructor() {
    makeAutoObservable(this);
  }

  get isPlus(): boolean {
    return this.plan === 'plus';
  }

  async load(): Promise<void> {
    try {
      const stored = await AsyncStorage.getItem(LOCAL_PLAN_KEY);
      if (stored === 'plus' || stored === 'basic') {
        runInAction(() => {
          this.plan = stored;
        });
      }
    } catch {
      // Keep the default basic plan when storage cannot be read.
    }
  }

  async choose(plan: LocalPlan): Promise<void> {
    runInAction(() => {
      this.plan = plan;
    });
    try {
      await AsyncStorage.setItem(LOCAL_PLAN_KEY, plan);
    } catch {
      // The choice still holds for this session.
    }
  }
}

export const localPlan = new LocalPlanStore();
